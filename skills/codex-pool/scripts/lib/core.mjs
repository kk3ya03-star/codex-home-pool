// Pure, side-effect-free scheduling, quota evaluation, and formatting logic.
// Separated from I/O and subprocess RPC so every policy edge case is deterministically unit-tested.

export const MIN_5H_REMAINING_PCT = 5;
export const MIN_7D_REMAINING_PCT = 2;

export const TIER_24H_SEC = 24 * 3600;
export const TIER_3H_SEC = 3 * 3600;
export const TIER_1H_SEC = 1 * 3600;

export const ACCOUNT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function validateAccountName(name) {
  if (typeof name !== "string" || !ACCOUNT_NAME_RE.test(name) || name === "." || name === "..") {
    throw new Error(
      `Invalid account name "${name}". Use 1-64 characters matching [a-zA-Z0-9._-] starting with an alphanumeric character.`
    );
  }
  return name;
}

export function decodeJwtPayload(token) {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

export function normalizeAccountSnapshot(acct, rpcRes, fetchedAtMs) {
  if (!rpcRes?.ok) {
    return {
      name: acct.name,
      codexHome: acct.codexHome,
      email: acct.email || null,
      planType: acct.planType || null,
      ok: false,
      error: rpcRes?.error || "unknown_error",
      fetchedAtMs
    };
  }

  const r = rpcRes.result || {};
  const rl = r.rateLimits || {};
  const primary = rl.primary || null;
  const secondary = rl.secondary || null;

  const primaryUsed = typeof primary?.usedPercent === "number" ? primary.usedPercent : null;
  const secondaryUsed = typeof secondary?.usedPercent === "number" ? secondary.usedPercent : null;

  const rawCredits = Array.isArray(r.rateLimitResetCredits?.credits) ? r.rateLimitResetCredits.credits : [];
  const availableCredits = rawCredits
    .filter((c) => c && c.status === "available")
    .map((c) => ({
      id: c.id,
      resetType: c.resetType || null,
      title: c.title || null,
      grantedAt: typeof c.grantedAt === "number" ? c.grantedAt : null,
      expiresAt: typeof c.expiresAt === "number" ? c.expiresAt : null
    }))
    .sort((a, b) => {
      const ea = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
      const eb = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
      return ea - eb;
    });

  return {
    name: acct.name,
    codexHome: acct.codexHome,
    email: acct.email || null,
    planType: rl.planType || acct.planType || null,
    accountId: r.accountId || null,
    ok: true,
    ordinaryUsageAllowed: Boolean(r.ordinaryUsageAllowed),
    rateLimitReachedType: rl.rateLimitReachedType || null,
    primary: primary
      ? {
          usedPercent: primaryUsed,
          remainingPercent: primaryUsed === null ? null : Math.max(0, 100 - primaryUsed),
          windowDurationMins: primary.windowDurationMins ?? 300,
          resetsAt: typeof primary.resetsAt === "number" ? primary.resetsAt : null
        }
      : null,
    secondary: secondary
      ? {
          usedPercent: secondaryUsed,
          remainingPercent: secondaryUsed === null ? null : Math.max(0, 100 - secondaryUsed),
          windowDurationMins: secondary.windowDurationMins ?? 10080,
          resetsAt: typeof secondary.resetsAt === "number" ? secondary.resetsAt : null
        }
      : null,
    resetCreditsAvailableCount:
      typeof r.rateLimitResetCredits?.availableCount === "number"
        ? r.rateLimitResetCredits.availableCount
        : availableCredits.length,
    resetCredits: availableCredits,
    fetchedAtMs
  };
}

export function hasAnyUsedQuota(snap) {
  const p = snap?.primary?.usedPercent ?? 0;
  const s = snap?.secondary?.usedPercent ?? 0;
  return p > 0 || s > 0;
}

export function getActiveCredits(snap, nowSec) {
  const list = Array.isArray(snap?.resetCredits) ? snap.resetCredits : [];
  return list
    .filter((c) => c.expiresAt === null || c.expiresAt > nowSec)
    .map((c) => ({
      ...c,
      remainingSec: c.expiresAt === null ? null : Math.max(0, c.expiresAt - nowSec)
    }))
    .sort((a, b) => {
      const ea = a.expiresAt ?? Number.MAX_SAFE_INTEGER;
      const eb = b.expiresAt ?? Number.MAX_SAFE_INTEGER;
      return ea - eb;
    });
}

export function evaluateAlerts(snapshots, creditAcks, nowSec, autoResetUnderSec = TIER_1H_SEC) {
  const alerts = [];
  for (const snap of snapshots) {
    if (!snap.ok) continue;
    const credits = getActiveCredits(snap, nowSec);
    if (credits.length === 0) continue;
    const soonest = credits[0];
    if (soonest.remainingSec === null || soonest.remainingSec > TIER_24H_SEC) continue;

    const used = hasAnyUsedQuota(snap);
    const ack = creditAcks?.[soonest.id] || null;
    let tier = "24h";
    let action = "info";

    if (soonest.remainingSec <= autoResetUnderSec) {
      tier = "1h";
      action = used ? "auto_reset_1h" : "skip_full_1h";
    } else if (soonest.remainingSec <= TIER_3H_SEC) {
      tier = "3h";
      if (!used) {
        action = "info_full";
      } else if (ack?.tier === "3h") {
        action = "acked_3h";
      } else {
        action = "ask_3h";
      }
    } else {
      tier = "24h";
      if (!used) {
        action = "info_full";
      } else if (ack?.tier === "24h" || ack?.tier === "3h") {
        action = "acked_24h";
      } else {
        action = "ask_24h";
      }
    }

    alerts.push({
      account: snap.name,
      email: snap.email,
      creditId: soonest.id,
      title: soonest.title,
      expiresAt: soonest.expiresAt,
      remainingSec: soonest.remainingSec,
      tier,
      action,
      primaryUsedPercent: snap.primary?.usedPercent ?? null,
      secondaryUsedPercent: snap.secondary?.usedPercent ?? null
    });
  }
  return alerts;
}

export function isAccountEligible(snap, excludedSet) {
  if (!snap || !snap.ok) return { ok: false, reason: snap?.error || "query_failed" };
  if (excludedSet?.has(snap.name)) return { ok: false, reason: "excluded" };
  if (!snap.ordinaryUsageAllowed) return { ok: false, reason: snap.rateLimitReachedType || "rate_limited" };
  const pRem = snap.primary?.remainingPercent;
  const sRem = snap.secondary?.remainingPercent;
  if (typeof pRem === "number" && pRem <= MIN_5H_REMAINING_PCT) {
    return { ok: false, reason: `5h_low(${pRem}%)` };
  }
  if (typeof sRem === "number" && sRem <= MIN_7D_REMAINING_PCT) {
    return { ok: false, reason: `7d_low(${sRem}%)` };
  }
  return { ok: true, reason: "available" };
}

export function selectBestAccount(snapshots, excludedSet, nowSec) {
  const candidates = [];
  const skipped = [];

  for (const snap of snapshots) {
    const check = isAccountEligible(snap, excludedSet);
    if (!check.ok) {
      skipped.push({ name: snap.name, reason: check.reason });
      continue;
    }
    const credits = getActiveCredits(snap, nowSec);
    const soonestExp = credits.length > 0 && credits[0].remainingSec !== null ? credits[0].remainingSec : null;
    const hasExpiring24h = soonestExp !== null && soonestExp <= TIER_24H_SEC;
    candidates.push({
      snap,
      hasExpiring24h,
      soonestExpSec: hasExpiring24h ? soonestExp : Number.MAX_SAFE_INTEGER,
      pRem: snap.primary?.remainingPercent ?? -1,
      sRem: snap.secondary?.remainingPercent ?? -1
    });
  }

  candidates.sort((a, b) => {
    if (a.hasExpiring24h !== b.hasExpiring24h) return a.hasExpiring24h ? -1 : 1;
    if (a.hasExpiring24h && a.soonestExpSec !== b.soonestExpSec) return a.soonestExpSec - b.soonestExpSec;
    if (b.pRem !== a.pRem) return b.pRem - a.pRem;
    if (b.sRem !== a.sRem) return b.sRem - a.sRem;
    return a.snap.name.localeCompare(b.snap.name);
  });

  if (candidates.length > 0) {
    const best = candidates[0];
    const reason = best.hasExpiring24h
      ? `expiring reset credit priority (soonest credit expires in ${formatDuration(best.soonestExpSec)})`
      : `highest remaining headroom (5h ${best.pRem}%, weekly ${best.sRem}%)`;
    return {
      selected: best.snap,
      reason,
      skipped,
      allLimited: false,
      suggestedReset: null
    };
  }

  const resetCandidates = snapshots
    .filter((s) => s.ok && !excludedSet?.has(s.name))
    .map((s) => {
      const credits = getActiveCredits(s, nowSec);
      return { snap: s, credit: credits[0] || null, sRem: s.secondary?.remainingPercent ?? -1 };
    })
    .filter((c) => c.credit !== null)
    .sort((a, b) => {
      const ea = a.credit.expiresAt ?? Number.MAX_SAFE_INTEGER;
      const eb = b.credit.expiresAt ?? Number.MAX_SAFE_INTEGER;
      if (ea !== eb) return ea - eb;
      return b.sRem - a.sRem;
    });

  const suggestedReset =
    resetCandidates.length > 0
      ? {
          account: resetCandidates[0].snap.name,
          email: resetCandidates[0].snap.email,
          creditId: resetCandidates[0].credit.id,
          expiresAt: resetCandidates[0].credit.expiresAt,
          remainingSec: resetCandidates[0].credit.remainingSec
        }
      : null;

  return {
    selected: null,
    reason: "all eligible accounts are rate-limited or below safety buffers",
    skipped,
    allLimited: true,
    suggestedReset
  };
}

export function buildResetIdempotencyKey(creditId) {
  return `codex-pool-reset-${creditId}`;
}

export function looksLikeRateLimitFailure(text) {
  if (!text) return false;
  return /(?:rate[_ -]?limit|usage[_ -]?limit|too many requests|\b429\b|credits[_ -]?depleted|quota exceeded|hit your usage limit)/i.test(
    String(text)
  );
}

export function formatDuration(sec) {
  if (sec === null || sec === undefined) return "no expiry";
  if (sec <= 0) return "expired";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d${h}h`;
  if (h > 0) return `${h}h${m}m`;
  return `${Math.max(1, m)}m`;
}

export function formatTsShort(unixSec) {
  if (typeof unixSec !== "number") return "-";
  const dt = new Date(unixSec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

export function renderMarkdownSummary({
  accounts,
  alerts,
  selection = null,
  autoResets = [],
  fromCache = false,
  cacheAgeSec = 0,
  nowSec = Math.floor(Date.now() / 1000)
}) {
  const lines = [];
  const cacheNote = fromCache ? `(cached ${cacheAgeSec}s ago)` : "(live)";
  lines.push(`### Codex Account Pool ${cacheNote}`);
  lines.push("");
  lines.push("| Account | 5h Remaining (Reset) | Weekly Remaining (Reset) | Reset Credits (Soonest Expiry) | Status |");
  lines.push("| :--- | :--- | :--- | :--- | :--- |");

  for (const a of accounts) {
    const label = a.email ? `\`${a.name}\` (${a.email})` : `\`${a.name}\``;
    if (!a.ok) {
      lines.push(`| ${label} | - | - | - | error: ${String(a.error || "").slice(0, 60)} |`);
      continue;
    }
    const pStr = a.primary
      ? `**${a.primary.remainingPercent}%** (${formatTsShort(a.primary.resetsAt)})`
      : "-";
    const sStr = a.secondary
      ? `**${a.secondary.remainingPercent}%** (${formatTsShort(a.secondary.resetsAt)})`
      : "-";

    const credits = getActiveCredits(a, nowSec);
    let cStr = `${credits.length}`;
    if (credits.length > 0 && credits[0].expiresAt !== null) {
      cStr = `${credits.length} (${formatTsShort(credits[0].expiresAt)}, in ${formatDuration(credits[0].remainingSec)})`;
    }

    let st = a.ordinaryUsageAllowed ? "ready" : "rate-limited";
    if (selection?.selected?.name === a.name) st = "**selected**";
    lines.push(`| ${label} | ${pStr} | ${sStr} | ${cStr} | ${st} |`);
  }

  if (selection) {
    lines.push("");
    if (selection.selected) {
      lines.push(`- **Selected**: \`${selection.selected.name}\` (\`${selection.selected.codexHome}\`) — ${selection.reason}`);
    } else {
      lines.push(`- **Selection**: ${selection.reason}`);
      if (selection.suggestedReset) {
        const sr = selection.suggestedReset;
        lines.push(
          `- **Suggested reset**: \`${sr.account}\` (${sr.email || ""}) has a credit expiring in ${formatDuration(sr.remainingSec)} — confirm before running \`reset ${sr.account}\``
        );
      }
    }
  }

  if (autoResets.length > 0) {
    lines.push("");
    for (const ar of autoResets) {
      lines.push(
        `- **Auto-redeemed expiring credit**: \`${ar.account}\` (\`${ar.creditId}\`) -> \`${ar.outcome}\`` +
          (ar.after?.ok
            ? ` (now 5h ${ar.after.primary?.remainingPercent}% / weekly ${ar.after.secondary?.remainingPercent}%)`
            : "")
      );
    }
  }

  const actionable = alerts.filter((x) => ["ask_24h", "ask_3h", "auto_reset_1h", "skip_full_1h"].includes(x.action));
  if (actionable.length > 0) {
    lines.push("");
    lines.push("**Expiring Reset-Credit Alerts**:");
    for (const al of actionable) {
      const usedText = `5h used ${al.primaryUsedPercent ?? 0}% / weekly used ${al.secondaryUsedPercent ?? 0}%`;
      if (al.action === "ask_24h" || al.action === "ask_3h") {
        lines.push(
          `- [<${al.tier}] \`${al.account}\` credit \`${al.creditId}\` expires ${formatTsShort(al.expiresAt)} (in ${formatDuration(al.remainingSec)}), ${usedText} — **ask user whether to redeem now**.`
        );
      } else if (al.action === "auto_reset_1h") {
        lines.push(
          `- [<1h] \`${al.account}\` credit \`${al.creditId}\` expires in ${formatDuration(al.remainingSec)}, ${usedText} — eligible for auto-reset (\`--auto-reset-under-mins 60\`).`
        );
      } else if (al.action === "skip_full_1h") {
        lines.push(
          `- [<1h skipped] \`${al.account}\` credit \`${al.creditId}\` expires in ${formatDuration(al.remainingSec)}, but 5h & weekly quotas are 100% full.`
        );
      }
    }
  }

  return lines.join("\n") + "\n";
}
