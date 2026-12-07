import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A gateway whose Claude OAuth token has expired keeps running and fails every
 * Claude session. Twice now that state has only been found by reading
 * `gateway.log` by hand — once at INFO, once over 24 days at WARN — so the log
 * level is not the signal. These cover the announcement that is: who gets told,
 * and how often.
 *
 * The connector send is the one edge that leaves the process, so it is stubbed;
 * the transition logic underneath is the real thing.
 */

const notices: string[] = [];
let catalogEmpty = false;

vi.mock("../../sessions/callbacks.js", () => ({
  notifyOperatorChannel: (message: string) => { notices.push(message); },
}));

vi.mock("../../shared/models.js", () => ({
  claudeCatalogIsEmpty: () => catalogEmpty,
  refreshClaudeModels: async () => {},
  refreshCodexModels: async () => {},
  refreshAntigravityModels: async () => {},
  refreshPiModels: async () => {},
  refreshGrokModels: async () => {},
  refreshHermesModels: async () => {},
}));

vi.mock("../../shared/engine-limits.js", () => ({ collectEngineLimits: async () => {} }));
vi.mock("../../shared/engine-health.js", () => ({ readEngineHealth: () => ({}) }));

const { startBackgroundRefreshes } = await import("../background-refresh.js");
type Refreshes = ReturnType<typeof startBackgroundRefreshes>;

/** The refreshes resolve through a fired-and-forgotten promise chain, so the
 *  announcement lands a few ticks after the call rather than inside it. */
async function settled(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) await new Promise((resolve) => setImmediate(resolve));
}

function start(): Refreshes {
  return startBackgroundRefreshes(() => ({}) as never, () => {});
}

beforeEach(() => {
  notices.length = 0;
  catalogEmpty = false;
});

describe("an empty Claude catalog reaches the operator", () => {
  it("says nothing while discovery keeps answering", async () => {
    const refreshes = start();
    await settled();
    refreshes.refreshModels();
    await settled();
    refreshes.stop();

    expect(notices).toEqual([]);
  });

  it("announces the state on the refresh that first sees it", async () => {
    const refreshes = start();
    await settled();
    expect(notices).toEqual([]);

    catalogEmpty = true;
    refreshes.refreshModels();
    await settled();
    refreshes.stop();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("0 models");
    expect(notices[0]).toContain("claude login");
  });

  it("announces a gateway that boots with no usable token", async () => {
    catalogEmpty = true;
    const refreshes = start();
    await settled();
    refreshes.stop();

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("0 models");
  });

  it("says it once, not once per refresh, while the state holds", async () => {
    catalogEmpty = true;
    const refreshes = start();
    await settled();
    for (let refresh = 0; refresh < 4; refresh += 1) {
      refreshes.refreshModels();
      await settled();
    }
    refreshes.stop();

    expect(notices).toHaveLength(1);
  });

  it("announces the recovery, so a cleared alert is not left standing", async () => {
    catalogEmpty = true;
    const refreshes = start();
    await settled();

    catalogEmpty = false;
    refreshes.refreshModels();
    await settled();
    refreshes.stop();

    expect(notices).toHaveLength(2);
    expect(notices[1]).toContain("answering again");
  });

  it("does not announce a recovery it never saw break", async () => {
    const refreshes = start();
    await settled();
    refreshes.refreshModels();
    await settled();
    refreshes.stop();

    expect(notices.filter((notice) => notice.includes("answering again"))).toEqual([]);
  });
});
