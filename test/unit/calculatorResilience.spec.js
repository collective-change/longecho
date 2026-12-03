import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";

const mockShowErrorMessage = vi.fn();
const mockNotifyCreate = vi.fn();
const mockLoggerInfo = vi.fn();
const mockLoggerWarn = vi.fn();
const mockGetBaseline = vi.fn();
const mockSaveBaseline = vi.fn();
const mockGetResultsOfAction = vi.fn();

let mockCurrentUser = { uid: "u-1" };

vi.mock("quasar", () => ({
  Notify: { create: (...args) => mockNotifyCreate(...args) }
}));

vi.mock("@/utils/util-show-error-message", () => ({
  showErrorMessage: (...args) => mockShowErrorMessage(...args)
}));

vi.mock("@/utils/logger", () => ({
  newTraceId: () => "trace-test-1",
  logger: {
    debug: vi.fn(),
    info: (...args) => mockLoggerInfo(...args),
    warn: (...args) => mockLoggerWarn(...args),
    error: vi.fn()
  }
}));

vi.mock("@/boot/i18n", () => ({
  i18n: { global: { t: (k) => k } }
}));

vi.mock("@/boot/firebase", () => ({
  firebaseAuth: {
    get currentUser() {
      return mockCurrentUser;
    }
  },
  firebaseDb: {},
  firebaseFunctions: {},
  firebaseConfig: { projectId: "demo-mipa" },
  useEmulators: true
}));

vi.mock("@/api/idb", () => ({
  default: {
    getBaseline: (...args) => mockGetBaseline(...args),
    saveBaseline: (...args) => mockSaveBaseline(...args),
    getResultsOfAction: (...args) => mockGetResultsOfAction(...args)
  }
}));

const { useCalculatorStore } = await import("@/store/store-calculator");
const { useCalcResultsStore } = await import("@/store/store-calcResults");

describe("todo585: store-calculator & store-calcResults resilience", () => {
  const originalWorker = window.Worker;
  let lastWorker = null;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCurrentUser = { uid: "u-1" };
    mockSaveBaseline.mockResolvedValue(undefined);
    mockGetBaseline.mockResolvedValue(undefined);
    mockGetResultsOfAction.mockResolvedValue(undefined);
    lastWorker = null;

    window.Worker = class FakeWorker {
      constructor() {
        this.messages = [];
        this.terminated = false;
        this.onmessage = null;
        this.onerror = null;
        this.onmessageerror = null;
        lastWorker = this;
      }
      postMessage(msg) {
        this.messages.push(msg);
      }
      terminate() {
        this.terminated = true;
      }
    };
  });

  afterEach(() => {
    window.Worker = originalWorker;
  });

  it("tags saved baselines with deterministic modelHash and records succeeded lastRun", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const calcStore = useCalculatorStore(pinia);
    const calcResultsStore = useCalcResultsStore(pinia);

    const baselinePayload = {
      resultsType: "baseline",
      modelId: "m1",
      timeSPoints: [0, 1],
      nodesValues: { n1: [10, 10] },
      calcTimeMs: 42
    };
    mockGetBaseline.mockImplementation(async () => mockSaveBaseline.mock.calls[0]?.[0]);

    await calcStore.calculate({
      calculationType: "baseline",
      orgId: "org-1",
      modelId: "m1",
      nodes: [{ id: "n1", symbol: "a", sysFormula: "10" }],
      simulationParams: { finalTimeNumber: 12 },
      roleNodes: {}
    });

    await lastWorker.onmessage({ data: baselinePayload });

    expect(mockSaveBaseline).toHaveBeenCalledTimes(1);
    const saved = mockSaveBaseline.mock.calls[0][0];
    expect(saved.modelHash).toMatch(/^[0-9a-f]{16}$/);
    expect(calcResultsStore.baseline.modelHash).toBe(saved.modelHash);
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(calcStore.activeModelId).toBeNull();
    expect(calcStore.lastRun).toMatchObject({
      modelId: "m1",
      modelHash: saved.modelHash,
      status: "succeeded",
      traceId: "trace-test-1"
    });
    expect(mockLoggerInfo).toHaveBeenCalled();
  });

  it("never wedges calculatorIsRunning on worker.onerror, onmessageerror, string error, unknown payload, or postMessage throw", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const calcStore = useCalculatorStore(pinia);
    const basePayload = {
      calculationType: "baseline",
      orgId: "org-1",
      modelId: "m1",
      nodes: [{ id: "n1", symbol: "a", sysFormula: "10" }]
    };

    // 1. worker.onerror
    await calcStore.calculate(basePayload);
    expect(calcStore.calculatorIsRunning).toBe(true);
    lastWorker.onerror({ message: "Worker OOM" });
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(lastWorker.terminated).toBe(true);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Worker error" });

    // 2. worker.onmessageerror
    await calcStore.calculate(basePayload);
    lastWorker.onmessageerror({});
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(lastWorker.terminated).toBe(true);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Worker message error" });

    // 3. string error payload
    await calcStore.calculate(basePayload);
    await lastWorker.onmessage({ data: "Fatal syntax failure" });
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(lastWorker.terminated).toBe(true);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Calculation error" });

    // 4. unexpected payload shape
    await calcStore.calculate(basePayload);
    await lastWorker.onmessage({ data: { unexpected: true } });
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(lastWorker.terminated).toBe(true);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Unexpected worker message" });

    // 5. rejected saveBaseline
    mockSaveBaseline.mockRejectedValueOnce(new Error("IDB quota exceeded"));
    await calcStore.calculate(basePayload);
    await lastWorker.onmessage({
      data: { resultsType: "baseline", modelId: "m1", timeSPoints: [0] }
    });
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(lastWorker.terminated).toBe(true);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Result handling error" });

    // 6. postMessage throw + null currentUser
    mockCurrentUser = null;
    window.Worker = class ThrowingWorker {
      postMessage() {
        throw new Error("Clone failed");
      }
      terminate() {
        this.terminated = true;
      }
    };
    await calcStore.calculate(basePayload);
    expect(calcStore.calculatorIsRunning).toBe(false);
    expect(calcStore.lastRun).toMatchObject({ status: "failed", errorType: "Dispatch error" });
  });

  it("store-calcResults drops stale out-of-order IDB responses and clears cross-model baseline", async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const calcResultsStore = useCalcResultsStore(pinia);

    let resolveFirst;
    let resolveSecond;
    mockGetBaseline
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveFirst = r;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveSecond = r;
          })
      );

    calcResultsStore.setBaseline({ modelId: "m-old", timeSPoints: [0, 1] });
    const p1 = calcResultsStore.loadBaseline("m1");
    // Cross-model baseline must clear immediately while m1 loads
    expect(calcResultsStore.baseline).toEqual({});

    const p2 = calcResultsStore.loadBaseline("m2");
    resolveSecond({ modelId: "m2", timeSPoints: [0, 1, 2] });
    await p2;
    expect(calcResultsStore.baseline.modelId).toBe("m2");

    // Late m1 response must be dropped and never overwrite m2
    resolveFirst({ modelId: "m1", timeSPoints: [0] });
    await p1;
    expect(calcResultsStore.baseline.modelId).toBe("m2");

    // Undefined IDB result normalizes to {}
    mockGetBaseline.mockResolvedValueOnce(undefined);
    await calcResultsStore.loadBaseline("m3");
    expect(calcResultsStore.baseline).toEqual({});
  });
});
