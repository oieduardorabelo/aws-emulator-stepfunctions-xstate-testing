import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AdjacencyMap, adjacencyMapToArray, getAdjacencyMap, getSimplePaths, serializeSnapshot } from "@xstate/graph";
import { type SnapshotFrom, assign, createMachine, initialTransition, transition } from "xstate";
import {
  isValidOrderAmount,
  ORDER_STATUS,
  type OrderLedgerState,
  WORKFLOW_ERROR,
  type WorkflowFailureError,
} from "../../src/domain/order-contract.ts";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const ATTESTATION_PATH = join(ROOT_DIR, ".cache", "verification-attestation.json");

interface AslCatchRule {
  readonly ErrorEquals: readonly string[];
  readonly Next: string;
}

interface AslStateDef {
  readonly Type: "Task" | "Fail" | "Succeed" | "Pass" | "Choice" | "Wait";
  readonly Next?: string;
  readonly End?: boolean;
  readonly Error?: string;
  readonly Catch?: readonly AslCatchRule[];
}

interface AslDefinition {
  readonly StartAt: string;
  readonly States: Record<string, AslStateDef>;
}

const ASL_DEFINITION = JSON.parse(readFileSync(ASL_PATH, "utf-8")) as AslDefinition;

export interface OrderContext {
  readonly orderExists: boolean;
  readonly amount: number;
  readonly validated: boolean;
  readonly ledger: OrderLedgerState;
  readonly paymentAuthorized: boolean;
  readonly inventoryReserved: boolean;
  readonly refundSent: boolean;
  readonly failureError: WorkflowFailureError;
}

export type OrderEvent =
  | { readonly type: "NEXT" }
  | { readonly type: `CATCH:${string}` };

interface BranchOracle {
  readonly guard?: (ctx: Readonly<OrderContext>) => boolean;
  readonly assign?: Partial<OrderContext>;
}

interface StateOracle {
  readonly next?: BranchOracle;
  readonly catches?: Readonly<Record<string, BranchOracle>>;
}

/**
 * Independent test oracle mapping ASL task transitions to abstract domain effects and input guards.
 * State names and transition targets are NEVER hardcoded here: they come from `src/order_workflow.asl.json`.
 */
const TASK_ORACLE: Readonly<Record<string, StateOracle>> = {
  ValidateOrder: {
    next: {
      guard: (ctx) => isValidOrderAmount(ctx.amount),
      assign: { validated: true },
    },
    catches: {
      [WORKFLOW_ERROR.INVALID_ORDER_CAUSE]: {
        guard: (ctx) => !isValidOrderAmount(ctx.amount),
        assign: { failureError: WORKFLOW_ERROR.INVALID_ORDER },
      },
    },
  },
  RecordOrder: {
    next: {
      guard: (ctx) => !ctx.orderExists,
      assign: { ledger: ORDER_STATUS.PENDING },
    },
    catches: {
      [WORKFLOW_ERROR.CONDITIONAL_CHECK_FAILED]: {
        guard: (ctx) => ctx.orderExists,
        assign: { failureError: WORKFLOW_ERROR.DUPLICATE_ORDER },
      },
    },
  },
  AuthorizePayment: {
    next: { assign: { paymentAuthorized: true } },
    catches: { [WORKFLOW_ERROR.PAYMENT_DECLINED]: {} },
  },
  MarkPaid: {
    next: { assign: { ledger: ORDER_STATUS.PAID } },
  },
  MarkPaymentFailed: {
    next: { assign: { ledger: ORDER_STATUS.FAILED, failureError: WORKFLOW_ERROR.PAYMENT_DECLINED } },
  },
  ReserveInventory: {
    next: { assign: { inventoryReserved: true } },
    catches: { [WORKFLOW_ERROR.INVENTORY_UNAVAILABLE]: {} },
  },
  MarkConfirmed: {
    next: { assign: { ledger: ORDER_STATUS.CONFIRMED } },
  },
  RefundPayment: {
    next: { assign: { refundSent: true } },
  },
  MarkRefunded: {
    next: { assign: { ledger: ORDER_STATUS.REFUNDED, failureError: WORKFLOW_ERROR.INVENTORY_UNAVAILABLE } },
  },
};

function collectEventsFromAsl(asl: AslDefinition): readonly OrderEvent[] {
  const catchErrors = new Set<string>();
  for (const def of Object.values(asl.States)) {
    for (const rule of def.Catch ?? []) {
      const err = rule.ErrorEquals[0];
      if (err) catchErrors.add(err);
    }
  }
  return [{ type: "NEXT" }, ...[...catchErrors].sort().map((err) => ({ type: `CATCH:${err}` as const }))];
}

function toXStateTransition(target: string, rule: BranchOracle | undefined) {
  const config: {
    target: string;
    guard?: ({ context }: { context: OrderContext }) => boolean;
    actions?: ReturnType<typeof assign<OrderContext, OrderEvent, undefined, OrderEvent, never>>;
  } = { target };

  if (rule?.guard) {
    const predicate = rule.guard;
    config.guard = ({ context }) => predicate(context);
  }
  if (rule?.assign) {
    const patch = rule.assign;
    config.actions = assign(({ context }) => ({ ...context, ...patch }));
  }
  return config;
}

function buildMachineFromAsl(asl: AslDefinition) {
  const states: Record<string, unknown> = {};

  for (const [stateName, def] of Object.entries(asl.States)) {
    if (def.Type === "Fail" || def.Type === "Succeed" || def.End) {
      states[stateName] = { type: "final" };
      continue;
    }

    const oracle = TASK_ORACLE[stateName];
    if (!oracle) {
      throw new Error(`Missing TASK_ORACLE entry for non-terminal ASL state "${stateName}"`);
    }

    const on: Record<string, unknown> = {};
    if (def.Next) {
      on["NEXT"] = toXStateTransition(def.Next, oracle.next);
    }
    for (const catchRule of def.Catch ?? []) {
      const errorName = catchRule.ErrorEquals[0];
      if (!errorName) continue;
      on[`CATCH:${errorName}`] = toXStateTransition(catchRule.Next, oracle.catches?.[errorName]);
    }

    states[stateName] = { on };
  }

  return createMachine({
    id: "OrderWorkflow",
    types: {} as {
      context: OrderContext;
      events: OrderEvent;
      input: { readonly orderExists: boolean; readonly amount: number };
    },
    initial: asl.StartAt,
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
    states: states as Record<string, never>,
  });
}

const ALL_EVENTS = collectEventsFromAsl(ASL_DEFINITION);
export const orderWorkflowMachine = buildMachineFromAsl(ASL_DEFINITION);
export type OrderSnapshot = SnapshotFrom<typeof orderWorkflowMachine>;

export interface ScenarioPath {
  readonly name: string;
  readonly orderExists: boolean;
  readonly amount: number;
  readonly paymentOutcome: "SUCCEED" | "DECLINE" | null;
  readonly inventoryOutcome: "SUCCEED" | "UNAVAILABLE" | null;
  readonly expectedStates: readonly string[];
  readonly expectedTerminalStatus: "SUCCEEDED" | "FAILED";
  readonly expectedLedger: OrderLedgerState;
  readonly expectedError: WorkflowFailureError;
  readonly expectedRefundSent: boolean;
}

const INVARIANTS: ReadonlyArray<{
  readonly name: string;
  readonly check: (pc: string, ctx: Readonly<OrderContext>) => boolean;
}> = [
  {
    name: "NoConfirmedWithoutValidationPaymentAndInventory",
    check: (pc, ctx) =>
      pc !== "OrderSucceeded" ||
      (ctx.validated &&
        ctx.ledger === ORDER_STATUS.CONFIRMED &&
        ctx.paymentAuthorized &&
        ctx.inventoryReserved &&
        !ctx.refundSent),
  },
  {
    name: "RefundedOnInventoryFailure",
    check: (pc, ctx) =>
      pc !== "FailInventory" ||
      (ctx.ledger === ORDER_STATUS.REFUNDED &&
        ctx.paymentAuthorized &&
        !ctx.inventoryReserved &&
        ctx.refundSent &&
        ctx.failureError === WORKFLOW_ERROR.INVENTORY_UNAVAILABLE),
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
  const pc = String(snapshot.value);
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
        const states = path.steps.map((s) => String(s.state.value));
        const ctx = path.state.context;
        let paymentOutcome: ScenarioPath["paymentOutcome"] = null;
        let inventoryOutcome: ScenarioPath["inventoryOutcome"] = null;

        for (let i = 1; i < path.steps.length; i++) {
          const fromState = String(path.steps[i - 1]!.state.value);
          const eventType = path.steps[i]!.event.type;
          if (fromState === "AuthorizePayment") {
            paymentOutcome = eventType === "NEXT" ? "SUCCEED" : "DECLINE";
          } else if (fromState === "ReserveInventory") {
            inventoryOutcome = eventType === "NEXT" ? "SUCCEED" : "UNAVAILABLE";
          }
        }

        const terminalName = String(path.state.value);
        const terminalDef = ASL_DEFINITION.States[terminalName];
        const expectedTerminalStatus = terminalDef?.Type === "Succeed" ? "SUCCEEDED" : "FAILED";

        scenarios.push({
          name: `exists=${ctx.orderExists}_amt=${ctx.amount}_pay=${paymentOutcome ?? "NONE"}_inv=${inventoryOutcome ?? "NONE"}`,
          orderExists: ctx.orderExists,
          amount: ctx.amount,
          paymentOutcome,
          inventoryOutcome,
          expectedStates: states,
          expectedTerminalStatus,
          expectedLedger: ctx.ledger,
          expectedError: ctx.failureError,
          expectedRefundSent: ctx.refundSent,
        });
      }
    }
  }

  return { distinctStates, scenarios };
}

function inferAslEvent(from: string, to: string): OrderEvent | null {
  const def = ASL_DEFINITION.States[from];
  if (!def) return null;
  if (def.Next === to) return { type: "NEXT" };
  for (const catchRule of def.Catch ?? []) {
    const err = catchRule.ErrorEquals[0];
    if (err && catchRule.Next === to) {
      return { type: `CATCH:${err}` };
    }
  }
  return null;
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
    const from = input.states[i]!;
    const to = input.states[i + 1]!;
    const event = inferAslEvent(from, to);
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
  return Object.keys(ASL_DEFINITION.States).sort();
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
