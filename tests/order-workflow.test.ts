import { beforeAll, describe, expect, test } from "bun:test";
import {
  type EmulatorClients,
  type ProvisionedWorkflow,
  createEmulatorClients,
  provisionOrderWorkflow,
} from "./helpers/emulator.ts";
import {
  buildCoverageAttestation,
  exploreAllPaths,
  getAslStateNames,
  verifyExecutionTrace,
} from "./helpers/model-checker.ts";
import {
  driveExecutionToCompletion,
  readEnteredStates,
  readOrderSideEffects,
  seedExistingOrder,
} from "./helpers/step-functions.ts";

// Step 1: Exhaustively explore every reachable state & path in the TypeScript model.
const model = exploreAllPaths();

describe("Exhaustive Step Functions verification on AWS Emulator", () => {
  let clients: EmulatorClients;
  let workflow: ProvisionedWorkflow;
  const coveredStates = new Set<string>();
  let executedPaths = 0;

  beforeAll(async () => {
    clients = await createEmulatorClients();
    workflow = await provisionOrderWorkflow(clients);
  });

  test("Step 1: Model checker proves invariants and weak-fair termination", () => {
    expect(model.distinctStates).toBe(19);
    expect(model.scenarios.length).toBe(6);
  });

  // Step 2: Run every reachable path on AWS Emulator and check trace + side effects.
  for (const scenario of model.scenarios) {
    test(`Step 2: Run path ${scenario.name}`, async () => {
      const orderId = `ord-${crypto.randomUUID().slice(0, 10)}`;
      if (scenario.orderExists) {
        await seedExistingOrder(clients, workflow.tableName, orderId);
      }

      const exec = await driveExecutionToCompletion({ clients, workflow, orderId, scenario });
      const states = await readEnteredStates(clients, exec.executionArn);
      const verifiedState = verifyExecutionTrace({
        states,
        orderExists: scenario.orderExists,
        amount: scenario.amount,
      });
      const sideEffects = await readOrderSideEffects(clients, workflow, orderId);

      expect(exec.status).toBe(scenario.expectedTerminalStatus);
      expect(exec.error ?? "NONE").toBe(scenario.expectedError);
      expect(states).toEqual(scenario.expectedStates);
      expect(verifiedState.failureError).toBe(scenario.expectedError);
      expect(sideEffects.ledger ?? "NONE").toBe(scenario.expectedLedger);
      expect(sideEffects.refundCount).toBe(scenario.expectedRefundSent ? 1 : 0);

      for (const s of states) coveredStates.add(s);
      executedPaths += 1;
    });
  }

  // Step 3: Negative checks proving the trace verifier catches broken or truncated runs.
  test("Step 3: Rejects illegal trace skipping RefundPayment", () => {
    expect(() =>
      verifyExecutionTrace({
        orderExists: false,
        amount: 100,
        states: ["ValidateOrder", "RecordOrder", "AuthorizePayment", "MarkPaid", "ReserveInventory", "FailInventory"],
      }),
    ).toThrow(/Illegal transition "ReserveInventory" -> "FailInventory"/);
  });

  test("Step 3: Rejects incomplete non-terminal trace", () => {
    expect(() =>
      verifyExecutionTrace({
        orderExists: false,
        amount: 100,
        states: ["ValidateOrder", "RecordOrder", "AuthorizePayment"],
      }),
    ).toThrow(/Expected trace to reach a terminal state/);
  });

  // Step 4: Attest 100% ASL state coverage and 100% path coverage.
  test("Step 4: Attests 100% ASL state and path coverage", () => {
    const attestation = buildCoverageAttestation({
      distinctStates: model.distinctStates,
      totalPaths: model.scenarios.length,
      coveredStates,
      executedPaths,
    });

    expect(attestation.modelCheck.livenessChecked).toEqual(["WeakFairTermination"]);
    expect(attestation.coverage.coveredAslStates).toEqual([...getAslStateNames()]);
    expect(attestation.coverage.stateCoveragePercent).toBe(100);
    expect(attestation.coverage.pathCoveragePercent).toBe(100);

    console.log("\n=== Verification Attestation ===");
    console.log(JSON.stringify(attestation, null, 2));
  });
});
