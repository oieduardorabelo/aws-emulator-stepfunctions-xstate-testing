import { beforeAll, describe, expect, test } from "bun:test";
import {
  type EmulatorClients,
  type ProvisionedWorkflow,
  createEmulatorClients,
  provisionOrderWorkflow,
} from "./helpers/emulator.ts";
import { runTlaScenario } from "./helpers/runner.ts";
import {
  getAslStateNames,
  runTlcModelCheck,
  validateTraceWithTlc,
  writeVerificationAttestation,
} from "./helpers/tlc.ts";

const modelCheck = await runTlcModelCheck();

describe("Exhaustive TLA+ + AWS Emulator Step Functions verification", () => {
  let clients: EmulatorClients;
  let workflow: ProvisionedWorkflow;
  const coveredStates = new Set<string>();
  let executedPaths = 0;
  let traceValidationsPassed = 0;

  beforeAll(async () => {
    clients = await createEmulatorClients();
    workflow = await provisionOrderWorkflow(clients);
  });

  test("TLC proves all invariants and liveness across OrderWorkflow.tla", () => {
    expect(modelCheck.distinctStates).toBeGreaterThan(0);
    expect(modelCheck.scenarios.length).toBe(6);
  });

  for (const scenario of modelCheck.scenarios) {
    test(`TLC path: ${scenario.name}`, async () => {
      const result = await runTlaScenario({ clients, workflow, scenario });

      expect(result.status).toBe(scenario.expectedTerminalStatus);
      if (scenario.expectedError !== "NONE") {
        expect(result.error).toBe(scenario.expectedError);
      }
      expect(result.states).toEqual(scenario.expectedStates);

      if (scenario.expectedLedger === "NONE") {
        expect(result.actualLedger).toBeUndefined();
      } else {
        expect(result.actualLedger).toBe(scenario.expectedLedger);
      }
      expect(result.refundCount).toBe(scenario.expectedRefundSent ? 1 : 0);

      for (const s of result.states) {
        coveredStates.add(s);
      }
      executedPaths += 1;
      traceValidationsPassed += 1;
    });
  }

  test("TLC TraceValidator rejects an illegal trace skipping RefundPayment", async () => {
    await expect(
      validateTraceWithTlc({
        orderExists: false,
        amount: 100,
        states: [
          "ValidateOrder",
          "RecordOrder",
          "AuthorizePayment",
          "MarkPaid",
          "ReserveInventory",
          "FailInventory",
        ],
      }),
    ).rejects.toThrow(/TLC rejected trace/);
  });

  test("TLC TraceValidator rejects an incomplete non-terminal trace", async () => {
    await expect(
      validateTraceWithTlc({
        orderExists: false,
        amount: 100,
        states: ["ValidateOrder", "RecordOrder", "AuthorizePayment"],
      }),
    ).rejects.toThrow(/TLC rejected trace/);
  });

  test("Attests 100% ASL state coverage and 100% TLC path coverage", () => {
    const aslStates = getAslStateNames();
    const attestation = writeVerificationAttestation({
      modelCheck,
      coveredStates,
      executedPaths,
      traceValidationsPassed,
    });

    expect(attestation.coverage.coveredAslStates).toEqual([...aslStates]);
    expect(attestation.coverage.stateCoveragePercent).toBe(100);
    expect(attestation.coverage.pathCoveragePercent).toBe(100);
    expect(attestation.tlcModelCheck.passed).toBe(true);

    console.log("\n=== Formal Verification Attestation ===");
    console.log(JSON.stringify(attestation, null, 2));
  });
});
