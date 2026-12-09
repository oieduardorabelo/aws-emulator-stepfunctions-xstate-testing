import { assign, setup } from "xstate";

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

export const ORDER_WORKFLOW_INVARIANTS: readonly {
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

export function assertWorkflowInvariants(
  state: WorkflowState,
  context: Readonly<OrderWorkflowContext>,
): void {
  for (const inv of ORDER_WORKFLOW_INVARIANTS) {
    if (!inv.check(state, context)) {
      throw new Error(`State "${state}" violated invariant "${inv.name}"`);
    }
  }
}
