import type { HistoryEvent } from "@aws-sdk/client-sfn";
import { assign, initialTransition, setup, transition } from "xstate";

export const WORKFLOW_STATES = [
  "RecordOrder",
  "RejectDuplicate",
  "AuthorizePayment",
  "MarkPaid",
  "MarkPaymentFailed",
  "FailPayment",
  "ReserveInventory",
  "MarkConfirmed",
  "OrderSucceeded",
  "RefundPayment",
  "MarkRefunded",
  "FailInventory",
] as const;

export type WorkflowState = (typeof WORKFLOW_STATES)[number];
export type LedgerStatus = "NONE" | "EXISTING" | "PENDING" | "PAID" | "CONFIRMED" | "REFUNDED" | "FAILED";
export type FailureError = "NONE" | "DuplicateOrder" | "PaymentDeclined" | "InventoryUnavailable";

export interface OrderWorkflowContext {
  readonly orderExists: boolean;
  readonly ledger: LedgerStatus;
  readonly paymentAuthorized: boolean;
  readonly inventoryReserved: boolean;
  readonly refundSent: boolean;
  readonly failureError: FailureError;
}

export type OrderWorkflowEvent =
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

const INVARIANTS: readonly {
  readonly name: string;
  readonly check: (state: WorkflowState, ctx: Readonly<OrderWorkflowContext>) => boolean;
}[] = [
  {
    name: "NoConfirmedWithoutPaymentAndInventory",
    check: (state, ctx) =>
      state !== "OrderSucceeded" ||
      (ctx.ledger === "CONFIRMED" &&
        ctx.paymentAuthorized &&
        ctx.inventoryReserved &&
        !ctx.refundSent),
  },
  {
    name: "RefundedOnInventoryFailure",
    check: (state, ctx) =>
      state !== "FailInventory" ||
      (ctx.ledger === "REFUNDED" &&
        ctx.paymentAuthorized &&
        !ctx.inventoryReserved &&
        ctx.refundSent &&
        ctx.failureError === "InventoryUnavailable"),
  },
  {
    name: "NoRefundWhenPaymentNotAuthorized",
    check: (_state, ctx) => ctx.paymentAuthorized || !ctx.refundSent,
  },
  {
    name: "DuplicateDoesNotOverwriteLedger",
    check: (_state, ctx) => !ctx.orderExists || ctx.ledger === "EXISTING",
  },
];

export const orderWorkflowMachine = setup({
  types: {
    context: {} as OrderWorkflowContext,
    events: {} as OrderWorkflowEvent,
    input: {} as { readonly orderExists: boolean },
  },
  guards: {
    isNewOrder: ({ context }) => !context.orderExists,
    isExistingOrder: ({ context }) => context.orderExists,
  },
}).createMachine({
  id: "OrderWorkflow",
  initial: "RecordOrder",
  context: ({ input }) => ({
    orderExists: input.orderExists,
    ledger: input.orderExists ? "EXISTING" : "NONE",
    paymentAuthorized: false,
    inventoryReserved: false,
    refundSent: false,
    failureError: "NONE",
  }),
  states: {
    RecordOrder: {
      on: {
        RECORD_OK: {
          target: "AuthorizePayment",
          guard: "isNewOrder",
          actions: assign({ ledger: "PENDING" }),
        },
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

const VALID_STATES = new Set<string>(WORKFLOW_STATES);

export function extractStatesFromHistory(events: readonly HistoryEvent[]): readonly WorkflowState[] {
  const states: WorkflowState[] = [];
  for (const event of events) {
    if ((event.type ?? "").endsWith("StateEntered")) {
      const name = event.stateEnteredEventDetails?.name;
      if (!name || !VALID_STATES.has(name)) {
        throw new Error(`Unknown ASL state in execution history: ${JSON.stringify(name)}`);
      }
      states.push(name as WorkflowState);
    }
  }
  return states;
}

function inferEvent(from: WorkflowState, to: WorkflowState): OrderWorkflowEvent | null {
  switch (from) {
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
    case "RejectDuplicate":
    case "FailPayment":
    case "OrderSucceeded":
    case "FailInventory":
      return null;
  }
}

function assertInvariants(
  state: WorkflowState,
  context: Readonly<OrderWorkflowContext>,
): void {
  for (const inv of INVARIANTS) {
    if (!inv.check(state, context)) {
      throw new Error(`State "${state}" violated invariant "${inv.name}"`);
    }
  }
}

export function verifyTraceWithXState(input: {
  readonly states: readonly WorkflowState[];
  readonly orderExists: boolean;
}): OrderWorkflowContext {
  if (input.states[0] !== "RecordOrder") {
    throw new Error(
      `Expected trace to start at "RecordOrder", got ${JSON.stringify(input.states[0])}`,
    );
  }

  let [snapshot] = initialTransition(orderWorkflowMachine, { orderExists: input.orderExists });
  assertInvariants(snapshot.value as WorkflowState, snapshot.context);

  for (let i = 0; i < input.states.length - 1; i++) {
    const from = input.states[i]!;
    const to = input.states[i + 1]!;
    const event = inferEvent(from, to);
    if (!event) {
      throw new Error(`Illegal transition "${from}" -> "${to}"`);
    }

    const [next] = transition(orderWorkflowMachine, snapshot, event);
    if (Object.is(next, snapshot)) {
      throw new Error(`XState rejected transition "${from}" -> "${to}" on "${event.type}"`);
    }

    assertInvariants(next.value as WorkflowState, next.context);
    snapshot = next;
  }

  if (snapshot.status !== "done") {
    throw new Error(
      `Expected trace to reach a final state, stopped at "${String(snapshot.value)}" (status: "${snapshot.status}")`,
    );
  }

  return snapshot.context;
}
