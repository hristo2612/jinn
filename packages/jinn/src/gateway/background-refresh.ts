/**
 * The periodic refreshes a running gateway keeps doing after boot.
 *
 * Both read the live config at fire time rather than the boot snapshot, so a
 * reload between ticks is respected, and both are unref'd: a background refresh
 * must never be the reason the process stays up.
 */

import type { GatewayEmit } from "../shared/gateway-events.js";
import type { JinnConfig } from "../shared/types.js";
import { logger } from "../shared/logger.js";
import { collectEngineLimits } from "../shared/engine-limits.js";
import { readEngineHealth } from "../shared/engine-health.js";
import {
  claudeCatalogIsEmpty,
  refreshAntigravityModels,
  refreshClaudeModels,
  refreshCodexModels,
  refreshGrokModels,
  refreshHermesModels,
  refreshPiModels,
} from "../shared/models.js";
import { notifyOperatorChannel } from "../sessions/callbacks.js";

/**
 * How often to re-run dynamic engine model discovery while the gateway is up.
 * Discovery otherwise only runs on boot, on config reload, and as a post-failure
 * fallback — so a gateway with multi-day uptime keeps serving a stale catalog and
 * never sees a model published after it booted. Six hours is cheap (a handful of
 * short-lived CLI spawns plus one Anthropic catalog GET) and bounds that staleness.
 */
export const MODEL_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * How often to re-read every engine's quota windows. Without it the health store
 * is written almost only by a turn that already failed, so each new session pays
 * one wasted turn to discover an engine is out of allowance. Fifteen minutes is
 * finer than any quota window resets and costs a few short-lived CLI spawns.
 */
export const ENGINE_HEALTH_REFRESH_INTERVAL_MS = 15 * 60 * 1000;

export interface BackgroundRefreshes {
  /** Re-discover models now. The config-reload path asks for this directly,
   *  because engine bins and auth may have changed under it. */
  refreshModels: () => void;
  stop: () => void;
}

/**
 * Tell the operator when Claude discovery starts, or stops, coming back empty.
 *
 * A gateway with no usable Claude token keeps running and fails every Claude
 * session, and twice now that has been found only by reading `gateway.log` by
 * hand. The connector this sends through is the one path out of the process that
 * needs no engine to work, so it is the only one that can report the engine being
 * gone — a detector that runs as a Claude session cannot.
 *
 * Reports the transition, not the state: refreshes fire every six hours and an
 * expired token sat for 24 days, which would be 96 identical messages. The
 * initial reading is `null` rather than `false` so a gateway that boots with a
 * dead token announces it instead of treating broken as the baseline it started
 * from — and so a first healthy reading announces nothing.
 */
function claudeCatalogAnnouncer(): () => void {
  let wasEmpty: boolean | null = null;
  return () => {
    const empty = claudeCatalogIsEmpty();
    if (empty === wasEmpty) return;
    const first = wasEmpty === null;
    wasEmpty = empty;
    if (empty) {
      notifyOperatorChannel("❌ Claude model discovery returned 0 models — no usable OAuth token. "
        + "Every Claude session will fail until `claude login` is run on the gateway host.");
    } else if (!first) {
      notifyOperatorChannel("✅ Claude model discovery is answering again.");
    }
  };
}

export function startBackgroundRefreshes(getConfig: () => JinnConfig, emit: GatewayEmit): BackgroundRefreshes {
  const announceClaudeCatalog = claudeCatalogAnnouncer();

  // Fire-and-forget: the registry serves known/synthesized fallbacks until the
  // snapshots land, then the web UI invalidates its cache via engines:updated.
  const refreshModels = (): void => {
    const config = getConfig();
    void Promise.all([
      refreshClaudeModels(config),
      refreshCodexModels(config),
      refreshAntigravityModels(config),
      refreshPiModels(config),
      refreshGrokModels(config),
      refreshHermesModels(config),
    ])
      .finally(() => { announceClaudeCatalog(); emit("engines:updated", {}); });
  };

  // collectEngineLimits already writes a fully-spent quota window through to the
  // health store, so this needs no persistence of its own — it only makes the
  // reading exist before a session burns a turn discovering it.
  const refreshEngineHealth = (): void => {
    void collectEngineLimits(getConfig())
      .then(() => {
        const unhealthy = Object.entries(readEngineHealth())
          .filter(([, health]) => health.state !== "ok")
          .map(([name, health]) => `${name}=${health.state}${health.until ? ` until ${health.until}` : ""}`);
        if (unhealthy.length > 0) logger.info(`Engine health: ${unhealthy.join(", ")}`);
      })
      .catch((error) => logger.warn(`Engine health refresh failed: ${String(error)}`));
  };

  refreshModels();
  refreshEngineHealth();
  const timers = [
    setInterval(refreshModels, MODEL_REFRESH_INTERVAL_MS),
    setInterval(refreshEngineHealth, ENGINE_HEALTH_REFRESH_INTERVAL_MS),
  ];
  for (const timer of timers) timer.unref?.();

  return { refreshModels, stop: () => { for (const timer of timers) clearInterval(timer); } };
}
