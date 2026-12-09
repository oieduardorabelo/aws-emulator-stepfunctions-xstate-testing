import type { HistoryEvent } from "@aws-sdk/client-sfn";
import { initialTransition, transition } from "xstate";
import {
  type OrderWorkflowContext,
  type OrderWorkflowEvent,
  WORKFLOW_STATES,
  type WorkflowState,
  assertWorkflowInvariants,
  orderWorkflowMachine,
} from "../../src/order-machine.ts";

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
  assertWorkflowInvariants(snapshot.value as WorkflowState, snapshot.context);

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

    assertWorkflowInvariants(next.value as WorkflowState, next.context);
    snapshot = next;
  }

  if (snapshot.status !== "done") {
    throw new Error(
      `Expected trace to reach a final state, stopped at "${String(snapshot.value)}" (status: "${snapshot.status}")`,
    );
  }

  return snapshot.context;
}
