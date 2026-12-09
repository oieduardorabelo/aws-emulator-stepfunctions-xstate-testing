import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

export interface ModelState {
  readonly pc: StateName;
  readonly orderExists: boolean;
  readonly amount: number;
  readonly validated: boolean;
  readonly ledger: LedgerStatus;
  readonly paymentAuthorized: boolean;
  readonly inventoryReserved: boolean;
  readonly refundSent: boolean;
  readonly failureError: FailureError;
}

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

const TERMINAL_STATES = new Set<StateName>([
  "RejectInvalidOrder",
  "RejectDuplicate",
  "FailPayment",
  "OrderSucceeded",
  "FailInventory",
]);

const INVARIANTS: ReadonlyArray<{
  readonly name: string;
  readonly check: (s: ModelState) => boolean;
}> = [
  {
    name: "NoConfirmedWithoutValidationPaymentAndInventory",
    check: (s) =>
      s.pc !== "OrderSucceeded" ||
      (s.validated && s.ledger === "CONFIRMED" && s.paymentAuthorized && s.inventoryReserved && !s.refundSent),
  },
  {
    name: "RefundedOnInventoryFailure",
    check: (s) =>
      s.pc !== "FailInventory" ||
      (s.ledger === "REFUNDED" &&
        s.paymentAuthorized &&
        !s.inventoryReserved &&
        s.refundSent &&
        s.failureError === "InventoryUnavailable"),
  },
  {
    name: "NoRefundWhenPaymentNotAuthorized",
    check: (s) => s.paymentAuthorized || !s.refundSent,
  },
  {
    name: "InvalidAmountNeverWritesDynamoDB",
    check: (s) =>
      s.pc !== "RejectInvalidOrder" ||
      (!s.validated && !s.paymentAuthorized && !s.refundSent && (s.orderExists || s.ledger === "NONE")),
  },
  {
    name: "DuplicateDoesNotOverwriteLedger",
    check: (s) => !s.orderExists || s.ledger === "EXISTING",
  },
];

function assertInvariants(state: ModelState): void {
  for (const inv of INVARIANTS) {
    if (!inv.check(state)) {
      throw new Error(`State "${state.pc}" violated invariant "${inv.name}"`);
    }
  }
}

function nextStates(s: ModelState): readonly ModelState[] {
  switch (s.pc) {
    case "ValidateOrder":
      return s.amount > 0
        ? [{ ...s, pc: "RecordOrder", validated: true }]
        : [{ ...s, pc: "RejectInvalidOrder", failureError: "InvalidOrder" }];
    case "RecordOrder":
      return s.orderExists
        ? [{ ...s, pc: "RejectDuplicate", failureError: "DuplicateOrder" }]
        : [{ ...s, pc: "AuthorizePayment", ledger: "PENDING" }];
    case "AuthorizePayment":
      return [
        { ...s, pc: "MarkPaid", paymentAuthorized: true },
        { ...s, pc: "MarkPaymentFailed" },
      ];
    case "MarkPaid":
      return [{ ...s, pc: "ReserveInventory", ledger: "PAID" }];
    case "MarkPaymentFailed":
      return [{ ...s, pc: "FailPayment", ledger: "FAILED", failureError: "PaymentDeclined" }];
    case "ReserveInventory":
      return [
        { ...s, pc: "MarkConfirmed", inventoryReserved: true },
        { ...s, pc: "RefundPayment" },
      ];
    case "MarkConfirmed":
      return [{ ...s, pc: "OrderSucceeded", ledger: "CONFIRMED" }];
    case "RefundPayment":
      return [{ ...s, pc: "MarkRefunded", refundSent: true }];
    case "MarkRefunded":
      return [{ ...s, pc: "FailInventory", ledger: "REFUNDED", failureError: "InventoryUnavailable" }];
    case "RejectInvalidOrder":
    case "RejectDuplicate":
    case "FailPayment":
    case "OrderSucceeded":
    case "FailInventory":
      return [];
  }
}

function createInitialState(orderExists: boolean, amount: number): ModelState {
  return {
    pc: "ValidateOrder",
    orderExists,
    amount,
    validated: false,
    ledger: orderExists ? "EXISTING" : "NONE",
    paymentAuthorized: false,
    inventoryReserved: false,
    refundSent: false,
    failureError: "NONE",
  };
}

function toScenarioPath(path: readonly ModelState[]): ScenarioPath {
  const end = path[path.length - 1]!;
  const pcs = path.map((s) => s.pc);
  const paymentOutcome = pcs.includes("MarkPaid")
    ? "SUCCEED"
    : pcs.includes("MarkPaymentFailed")
      ? "DECLINE"
      : null;
  const inventoryOutcome = pcs.includes("MarkConfirmed")
    ? "SUCCEED"
    : pcs.includes("RefundPayment")
      ? "UNAVAILABLE"
      : null;

  return {
    name: `exists=${end.orderExists}_amt=${end.amount}_pay=${paymentOutcome ?? "NONE"}_inv=${inventoryOutcome ?? "NONE"}`,
    orderExists: end.orderExists,
    amount: end.amount,
    paymentOutcome,
    inventoryOutcome,
    expectedStates: pcs,
    expectedTerminalStatus: end.pc === "OrderSucceeded" ? "SUCCEEDED" : "FAILED",
    expectedLedger: end.ledger,
    expectedError: end.failureError,
    expectedRefundSent: end.refundSent,
  };
}

export function exploreAllPaths(): {
  readonly distinctStates: number;
  readonly scenarios: readonly ScenarioPath[];
} {
  const distinct = new Set<string>();
  const scenarios: ScenarioPath[] = [];
  const queue: ModelState[][] = [];

  for (const orderExists of [false, true]) {
    for (const amount of [0, 100]) {
      queue.push([createInitialState(orderExists, amount)]);
    }
  }

  while (queue.length > 0) {
    const path = queue.shift()!;
    const current = path[path.length - 1]!;
    distinct.add(JSON.stringify(current));
    assertInvariants(current);

    if (TERMINAL_STATES.has(current.pc)) {
      scenarios.push(toScenarioPath(path));
      continue;
    }

    const children = nextStates(current);
    if (children.length === 0) {
      throw new Error(`Deadlock reached at non-terminal state "${current.pc}"`);
    }
    for (const child of children) {
      queue.push([...path, child]);
    }
  }

  return {
    distinctStates: distinct.size,
    scenarios: scenarios.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function verifyExecutionTrace(input: {
  readonly states: readonly string[];
  readonly orderExists: boolean;
  readonly amount: number;
}): ModelState {
  let current = createInitialState(input.orderExists, input.amount);
  assertInvariants(current);

  if (input.states[0] !== current.pc) {
    throw new Error(`Expected trace to start at "${current.pc}", got ${JSON.stringify(input.states[0])}`);
  }

  for (let i = 1; i < input.states.length; i++) {
    const targetPc = input.states[i]!;
    const next = nextStates(current).find((candidate) => candidate.pc === targetPc);
    if (!next) {
      throw new Error(`Illegal transition "${current.pc}" -> "${targetPc}"`);
    }
    assertInvariants(next);
    current = next;
  }

  if (!TERMINAL_STATES.has(current.pc)) {
    throw new Error(`Expected trace to reach a terminal state, stopped at "${current.pc}"`);
  }

  return current;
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
