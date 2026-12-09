import { beforeAll, describe, expect, test } from "bun:test";
import {
  type EmulatorClients,
  type ProvisionedWorkflow,
  createEmulatorClients,
  provisionOrderWorkflow,
} from "./helpers/emulator.ts";
import { runOrderWorkflow } from "./helpers/runner.ts";
import { verifyTraceWithXState } from "./helpers/trace-verifier.ts";

describe("Order Step Functions workflow on AWS Emulator", () => {
  let clients: EmulatorClients;
  let workflow: ProvisionedWorkflow;

  beforeAll(async () => {
    clients = await createEmulatorClients();
    workflow = await provisionOrderWorkflow(clients);
  });

  test("Scenario 1: Happy path confirms order in DynamoDB with no refund", async () => {
    const result = await runOrderWorkflow({
      clients,
      workflow,
      paymentOutcome: "SUCCEED",
      inventoryOutcome: "SUCCEED",
    });

    expect(result.status).toBe("SUCCEEDED");
    expect(result.actualLedger).toBe("CONFIRMED");
    expect(result.refundCount).toBe(0);
    expect(result.states).toEqual([
      "RecordOrder",
      "AuthorizePayment",
      "MarkPaid",
      "ReserveInventory",
      "MarkConfirmed",
      "OrderSucceeded",
    ]);
  });

  test("Scenario 2: Payment declined stops before inventory and marks order FAILED", async () => {
    const result = await runOrderWorkflow({
      clients,
      workflow,
      paymentOutcome: "DECLINE",
    });

    expect(result.status).toBe("FAILED");
    expect(result.error).toBe("PaymentDeclined");
    expect(result.actualLedger).toBe("FAILED");
    expect(result.refundCount).toBe(0);
    expect(result.states).toEqual([
      "RecordOrder",
      "AuthorizePayment",
      "MarkPaymentFailed",
      "FailPayment",
    ]);
  });

  test("Scenario 3: Inventory unavailable triggers SQS refund and marks order REFUNDED", async () => {
    const result = await runOrderWorkflow({
      clients,
      workflow,
      paymentOutcome: "SUCCEED",
      inventoryOutcome: "UNAVAILABLE",
    });

    expect(result.status).toBe("FAILED");
    expect(result.error).toBe("InventoryUnavailable");
    expect(result.actualLedger).toBe("REFUNDED");
    expect(result.refundCount).toBe(1);
    expect(result.states).toEqual([
      "RecordOrder",
      "AuthorizePayment",
      "MarkPaid",
      "ReserveInventory",
      "RefundPayment",
      "MarkRefunded",
      "FailInventory",
    ]);
  });

  test("Scenario 4: Duplicate orderId is rejected without overwriting existing DynamoDB item", async () => {
    const result = await runOrderWorkflow({
      clients,
      workflow,
      orderExists: true,
    });

    expect(result.status).toBe("FAILED");
    expect(result.error).toBe("DuplicateOrder");
    expect(result.actualLedger).toBe("EXISTING");
    expect(result.refundCount).toBe(0);
    expect(result.states).toEqual([
      "RecordOrder",
      "RejectDuplicate",
    ]);
  });

  test("XState verifier catches a broken trace that skips RefundPayment", () => {
    expect(() =>
      verifyTraceWithXState({
        orderExists: false,
        states: [
          "RecordOrder",
          "AuthorizePayment",
          "MarkPaid",
          "ReserveInventory",
          "FailInventory",
        ],
      }),
    ).toThrow(/Illegal transition "ReserveInventory" -> "FailInventory"/);
  });

  test("XState guard rejects duplicate order taking new-order branch", () => {
    expect(() =>
      verifyTraceWithXState({
        orderExists: true,
        states: [
          "RecordOrder",
          "AuthorizePayment",
          "MarkPaid",
          "ReserveInventory",
          "MarkConfirmed",
          "OrderSucceeded",
        ],
      }),
    ).toThrow(/XState rejected transition "RecordOrder" -> "AuthorizePayment"/);
  });

  test("XState verifier rejects an incomplete trace that does not reach a final state", () => {
    expect(() =>
      verifyTraceWithXState({
        orderExists: false,
        states: ["RecordOrder", "AuthorizePayment"],
      }),
    ).toThrow(/Expected trace to reach a final state/);
  });
});
