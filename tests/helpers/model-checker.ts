import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AdjacencyMap, adjacencyMapToArray, getAdjacencyMap, getSimplePaths, serializeSnapshot } from "@xstate/graph";
import { type SnapshotFrom, assign, initialTransition, setup, transition } from "xstate";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const ATTESTATION_PATH = join(ROOT_DIR, ".cache", "verification-attestation.json");

export type StateName =
  | "ValidateOrder"
  | "RejectInvalidOrder"
  | "RecordOrder"
  | "RejectDuplicate"
  | "AuthorizePayment"
  | "MarkPaid"
  | "MarkPaymentFailed"
  | "FailPayment"
  | "ReserveInventory"
  | "MarkConfirmed"
  | "OrderSucceeded"
  | "RefundPayment"
  | "MarkRefunded"
  | "FailInventory";

export type LedgerStatus =
  | "NONE"
  | "EXISTING"
  | "PENDING"
  | "PAID"
  | "CONFIRMED"
  | "REFUNDED"
  | "FAILED";

export type FailureError =
  | "NONE"
  | "InvalidOrder"
  | "DuplicateOrder"
  | "PaymentDeclined"
  | "InventoryUnavailable";

export interface OrderContext {
  readonly orderExists: boolean;
  readonly amount: number;
  readonly validated: boolean;
  readonly ledger: LedgerStatus;
  readonly paymentAuthorized: boolean;
  readonly inventoryReserved: boolean;
  readonly refundSent: boolean;
  readonly failureError: FailureError;
}

export type OrderEvent =
  | { readonly type: "VALIDATE_OK" }
  | { readonly type: "VALIDATE_INVALID" }
  | { readonly type: "RECORD_OK" }
  | { readonly type: "RECORD_DUPLICATE" }
  | { readonly type: "PAYMENT_SUCCEEDED" }
  | { readonly type: "PAYMENT_DECLINED" }
  | { readonly type: "LEDGER_PAID" }
  | { readonly type: "LEDGER_PAYMENT_FAILED" }
  | { readonly type: "INVENTORY_SUCCEEDED" }
  | { readonly type: "INVENTORY_UNAVAILABLE" }
  | { readonly type: "LEDGER_CONFIRMED" }
  | { readonly type: "REFUND_DISPATCHED" }
  | { readonly type: "LEDGER_REFUNDED" };

const ALL_EVENTS: readonly OrderEvent[] = [
  { type: "VALIDATE_OK" },
  { type: "VALIDATE_INVALID" },
  { type: "RECORD_OK" },
  { type: "RECORD_DUPLICATE" },
  { type: "PAYMENT_SUCCEEDED" },
  { type: "PAYMENT_DECLINED" },
  { type: "LEDGER_PAID" },
  { type: "LEDGER_PAYMENT_FAILED" },
  { type: "INVENTORY_SUCCEEDED" },
  { type: "INVENTORY_UNAVAILABLE" },
  { type: "LEDGER_CONFIRMED" },
  { type: "REFUND_DISPATCHED" },
  { type: "LEDGER_REFUNDED" },
];

export const orderWorkflowMachine = setup({
  types: {
    context: {} as OrderContext,
    events: {} as OrderEvent,
    input: {} as { readonly orderExists: boolean; readonly amount: number },
  },
  guards: {
    isValidAmount: ({ context }) => context.amount > 0,
    isInvalidAmount: ({ context }) => context.amount <= 0,
    isNewOrder: ({ context }) => !context.orderExists,
    isExistingOrder: ({ context }) => context.orderExists,
  },
}).createMachine({
  id: "OrderWorkflow",
  initial: "ValidateOrder",
  context: ({ input }) => ({
    orderExists: input.orderExists,
    amount: input.amount,
    validated: false,
    ledger: input.orderExists ? "EXISTING" : "NONE",
    paymentAuthorized: false,
    inventoryReserved: false,
    refundSent: false,
    failureError: "NONE",
  }),
  states: {
    ValidateOrder: {
      on: {
        VALIDATE_OK: { target: "RecordOrder", guard: "isValidAmount", actions: assign({ validated: true }) },
        VALIDATE_INVALID: {
          target: "RejectInvalidOrder",
          guard: "isInvalidAmount",
          actions: assign({ failureError: "InvalidOrder" }),
        },
      },
    },
    RejectInvalidOrder: { type: "final" },
    RecordOrder: {
      on: {
        RECORD_OK: { target: "AuthorizePayment", guard: "isNewOrder", actions: assign({ ledger: "PENDING" }) },
        RECORD_DUPLICATE: {
          target: "RejectDuplicate",
          guard: "isExistingOrder",
          actions: assign({ failureError: "DuplicateOrder" }),
        },
      },
    },
    RejectDuplicate: { type: "final" },
    AuthorizePayment: {
      on: {
        PAYMENT_SUCCEEDED: { target: "MarkPaid", actions: assign({ paymentAuthorized: true }) },
        PAYMENT_DECLINED: "MarkPaymentFailed",
      },
    },
    MarkPaid: {
      on: { LEDGER_PAID: { target: "ReserveInventory", actions: assign({ ledger: "PAID" }) } },
    },
    MarkPaymentFailed: {
      on: {
        LEDGER_PAYMENT_FAILED: {
          target: "FailPayment",
          actions: assign({ ledger: "FAILED", failureError: "PaymentDeclined" }),
        },
      },
    },
    FailPayment: { type: "final" },
    ReserveInventory: {
      on: {
        INVENTORY_SUCCEEDED: { target: "MarkConfirmed", actions: assign({ inventoryReserved: true }) },
        INVENTORY_UNAVAILABLE: "RefundPayment",
      },
    },
    MarkConfirmed: {
      on: { LEDGER_CONFIRMED: { target: "OrderSucceeded", actions: assign({ ledger: "CONFIRMED" }) } },
    },
    OrderSucceeded: { type: "final" },
    RefundPayment: {
      on: { REFUND_DISPATCHED: { target: "MarkRefunded", actions: assign({ refundSent: true }) } },
    },
    MarkRefunded: {
      on: {
        LEDGER_REFUNDED: {
          target: "FailInventory",
          actions: assign({ ledger: "REFUNDED", failureError: "InventoryUnavailable" }),
        },
      },
    },
    FailInventory: { type: "final" },
  },
});

export type OrderSnapshot = SnapshotFrom<typeof orderWorkflowMachine>;

export interface ScenarioPath {
  readonly name: string;
  readonly orderExists: boolean;
  readonly amount: number;
  readonly paymentOutcome: "SUCCEED" | "DECLINE" | null;
  readonly inventoryOutcome: "SUCCEED" | "UNAVAILABLE" | null;
  readonly expectedStates: readonly StateName[];
  readonly expectedTerminalStatus: "SUCCEEDED" | "FAILED";
  readonly expectedLedger: LedgerStatus;
  readonly expectedError: FailureError;
  readonly expectedRefundSent: boolean;
}

const INVARIANTS: ReadonlyArray<{
  readonly name: string;
  readonly check: (pc: StateName, ctx: Readonly<OrderContext>) => boolean;
}> = [
  {
    name: "NoConfirmedWithoutValidationPaymentAndInventory",
    check: (pc, ctx) =>
      pc !== "OrderSucceeded" ||
      (ctx.validated && ctx.ledger === "CONFIRMED" && ctx.paymentAuthorized && ctx.inventoryReserved && !ctx.refundSent),
  },
  {
    name: "RefundedOnInventoryFailure",
    check: (pc, ctx) =>
      pc !== "FailInventory" ||
      (ctx.ledger === "REFUNDED" &&
        ctx.paymentAuthorized &&
        !ctx.inventoryReserved &&
        ctx.refundSent &&
        ctx.failureError === "InventoryUnavailable"),
  },
  {
    name: "NoRefundWhenPaymentNotAuthorized",
    check: (_pc, ctx) => ctx.paymentAuthorized || !ctx.refundSent,
  },
  {
    name: "InvalidAmountNeverWritesDynamoDB",
    check: (pc, ctx) =>
      pc !== "RejectInvalidOrder" ||
      (!ctx.validated && !ctx.paymentAuthorized && !ctx.refundSent && (ctx.orderExists || ctx.ledger === "NONE")),
  },
  {
    name: "DuplicateDoesNotOverwriteLedger",
    check: (_pc, ctx) => !ctx.orderExists || ctx.ledger === "EXISTING",
  },
];

function assertInvariants(snapshot: OrderSnapshot): void {
  const pc = snapshot.value as StateName;
  for (const inv of INVARIANTS) {
    if (!inv.check(pc, snapshot.context)) {
      throw new Error(`State "${pc}" violated invariant "${inv.name}"`);
    }
  }
}

/**
 * Graph runner checking weak-fair termination (<>Terminal): every reachable state must
 * have a path to a `type: "final"` state (no deadlocks or inescapable cycles).
 */
function assertWeakFairTermination(adj: AdjacencyMap<OrderSnapshot, OrderEvent>): void {
  const reverseEdges = new Map<string, string[]>();
  const hasOutgoing = new Set<string>();
  const canReachTerminal = new Set<string>();
  const queue: string[] = [];

  for (const { state, nextState } of adjacencyMapToArray(adj)) {
    const srcKey = serializeSnapshot(state);
    const dstKey = serializeSnapshot(nextState);
    hasOutgoing.add(srcKey);
    const list = reverseEdges.get(dstKey) ?? [];
    list.push(srcKey);
    reverseEdges.set(dstKey, list);
  }

  for (const [key, entry] of Object.entries(adj)) {
    assertInvariants(entry.state);
    if (entry.state.status === "done") {
      canReachTerminal.add(key);
      queue.push(key);
    } else if (!hasOutgoing.has(key)) {
      throw new Error(`Deadlock at non-terminal state "${String(entry.state.value)}"`);
    }
  }

  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const prev of reverseEdges.get(curr) ?? []) {
      if (!canReachTerminal.has(prev)) {
        canReachTerminal.add(prev);
        queue.push(prev);
      }
    }
  }

  for (const [key, entry] of Object.entries(adj)) {
    if (!canReachTerminal.has(key)) {
      throw new Error(`Liveness violation: state "${String(entry.state.value)}" cannot reach termination`);
    }
  }
}

export function exploreAllPaths(): {
  readonly distinctStates: number;
  readonly scenarios: readonly ScenarioPath[];
} {
  let distinctStates = 0;
  const scenarios: ScenarioPath[] = [];

  for (const orderExists of [false, true]) {
    for (const amount of [0, 100]) {
      const input = { orderExists, amount };
      const adj = getAdjacencyMap(orderWorkflowMachine, { input, events: ALL_EVENTS });
      assertWeakFairTermination(adj);
      distinctStates += Object.keys(adj).length;

      const paths = getSimplePaths(orderWorkflowMachine, {
        input,
        events: ALL_EVENTS,
        toState: (s) => s.status === "done",
      });

      for (const path of paths) {
        const states: StateName[] = path.steps.map((s) => s.state.value as StateName);
        const ctx = path.state.context;
        const paymentOutcome = states.includes("MarkPaid")
          ? "SUCCEED"
          : states.includes("MarkPaymentFailed")
            ? "DECLINE"
            : null;
        const inventoryOutcome = states.includes("MarkConfirmed")
          ? "SUCCEED"
          : states.includes("RefundPayment")
            ? "UNAVAILABLE"
            : null;

        scenarios.push({
          name: `exists=${ctx.orderExists}_amt=${ctx.amount}_pay=${paymentOutcome ?? "NONE"}_inv=${inventoryOutcome ?? "NONE"}`,
          orderExists: ctx.orderExists,
          amount: ctx.amount,
          paymentOutcome,
          inventoryOutcome,
          expectedStates: states,
          expectedTerminalStatus: path.state.value === "OrderSucceeded" ? "SUCCEEDED" : "FAILED",
          expectedLedger: ctx.ledger,
          expectedError: ctx.failureError,
          expectedRefundSent: ctx.refundSent,
        });
      }
    }
  }

  return {
    distinctStates,
    scenarios: scenarios.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function inferEvent(from: StateName, to: StateName): OrderEvent | null {
  switch (from) {
    case "ValidateOrder":
      if (to === "RecordOrder") return { type: "VALIDATE_OK" };
      if (to === "RejectInvalidOrder") return { type: "VALIDATE_INVALID" };
      return null;
    case "RecordOrder":
      if (to === "AuthorizePayment") return { type: "RECORD_OK" };
      if (to === "RejectDuplicate") return { type: "RECORD_DUPLICATE" };
      return null;
    case "AuthorizePayment":
      if (to === "MarkPaid") return { type: "PAYMENT_SUCCEEDED" };
      if (to === "MarkPaymentFailed") return { type: "PAYMENT_DECLINED" };
      return null;
    case "MarkPaid":
      return to === "ReserveInventory" ? { type: "LEDGER_PAID" } : null;
    case "MarkPaymentFailed":
      return to === "FailPayment" ? { type: "LEDGER_PAYMENT_FAILED" } : null;
    case "ReserveInventory":
      if (to === "MarkConfirmed") return { type: "INVENTORY_SUCCEEDED" };
      if (to === "RefundPayment") return { type: "INVENTORY_UNAVAILABLE" };
      return null;
    case "MarkConfirmed":
      return to === "OrderSucceeded" ? { type: "LEDGER_CONFIRMED" } : null;
    case "RefundPayment":
      return to === "MarkRefunded" ? { type: "REFUND_DISPATCHED" } : null;
    case "MarkRefunded":
      return to === "FailInventory" ? { type: "LEDGER_REFUNDED" } : null;
    case "RejectInvalidOrder":
    case "RejectDuplicate":
    case "FailPayment":
    case "OrderSucceeded":
    case "FailInventory":
      return null;
  }
}

export function verifyExecutionTrace(input: {
  readonly states: readonly string[];
  readonly orderExists: boolean;
  readonly amount: number;
}): OrderContext {
  let [snapshot] = initialTransition(orderWorkflowMachine, {
    orderExists: input.orderExists,
    amount: input.amount,
  });
  assertInvariants(snapshot);

  if (input.states[0] !== snapshot.value) {
    throw new Error(`Expected trace to start at "${String(snapshot.value)}", got ${JSON.stringify(input.states[0])}`);
  }

  for (let i = 0; i < input.states.length - 1; i++) {
    const from = input.states[i] as StateName;
    const to = input.states[i + 1] as StateName;
    const event = inferEvent(from, to);
    if (!event) {
      throw new Error(`Illegal transition "${from}" -> "${to}"`);
    }

    const [next] = transition(orderWorkflowMachine, snapshot, event);
    if (Object.is(next, snapshot)) {
      throw new Error(`XState rejected transition "${from}" -> "${to}" on "${event.type}"`);
    }
    assertInvariants(next);
    snapshot = next;
  }

  if (snapshot.status !== "done") {
    throw new Error(`Expected trace to reach a terminal state, stopped at "${String(snapshot.value)}"`);
  }

  return snapshot.context;
}

export function getAslStateNames(): readonly string[] {
  const asl = JSON.parse(readFileSync(ASL_PATH, "utf-8")) as { States: Record<string, unknown> };
  return Object.keys(asl.States).sort();
}

export function buildCoverageAttestation(input: {
  readonly distinctStates: number;
  readonly totalPaths: number;
  readonly coveredStates: ReadonlySet<string>;
  readonly executedPaths: number;
}) {
  const aslStates = getAslStateNames();
  const missingStates = aslStates.filter((s) => !input.coveredStates.has(s));
  if (missingStates.length > 0) {
    throw new Error(`Incomplete ASL state coverage! Missing: ${missingStates.join(", ")}`);
  }

  const attestation = {
    generatedAt: new Date().toISOString(),
    aslSha256: createHash("sha256").update(readFileSync(ASL_PATH)).digest("hex"),
    modelCheck: {
      distinctStates: input.distinctStates,
      invariantsChecked: INVARIANTS.map((i) => i.name),
      livenessChecked: ["WeakFairTermination"],
      passed: true,
    },
    coverage: {
      totalAslStates: aslStates.length,
      coveredAslStates: [...input.coveredStates].sort(),
      stateCoveragePercent: 100,
      totalPaths: input.totalPaths,
      executedPaths: input.executedPaths,
      pathCoveragePercent: Math.round((input.executedPaths / input.totalPaths) * 100),
    },
  };

  mkdirSync(join(ROOT_DIR, ".cache"), { recursive: true });
  writeFileSync(ATTESTATION_PATH, `${JSON.stringify(attestation, null, 2)}\n`, "utf-8");
  return attestation;
}
