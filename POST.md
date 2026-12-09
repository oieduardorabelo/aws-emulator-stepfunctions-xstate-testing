# Exhaustive Step Functions Verification with AWS Emulator and TypeScript

*How to write a 100% TypeScript state-space prover for AWS Step Functions, run every reachable path on AWS Emulator with a TypeScript Lambda, DynamoDB, and SQS, and output a 100% state and path coverage attestation in one command.*

Suppose you write an order fulfillment workflow in AWS Step Functions. It validates the order with a TypeScript Lambda function, writes an order to DynamoDB, waits for a payment callback over SQS, reserves inventory, and refunds the payment if inventory fails.

Then you write one or two tests against mocked JSON responses. They pass, so you ship it... right?

Weeks later, a duplicate `orderId` slips in, or inventory fails *after* payment succeeded and a missing `Catch` leaves DynamoDB saying `PAID` for a cancelled order.

You can hand-pick a few tests, or you can write a small state-space model checker in TypeScript that finds every reachable path, runs all of them on **[AWS Emulator](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-emulator-now-available/)**, and proves every `GetExecutionHistory` trace stays inside your invariants.

This guide walks you through the setup. We build a 14-state order saga with an external TypeScript Lambda, DynamoDB, and SQS, auto-start AWS Emulator in Docker, explore all reachable paths with a pure TypeScript BFS prover, verify every execution history, and output a coverage attestation.

## AWS Emulator and TypeScript model checking in one minute

**[AWS Emulator](https://github.com/aws/aws-emulator)** is a local, in-memory AWS API emulator from AWS, built from the same Smithy models (AWS's service schema language) as the AWS SDKs. You run it on `127.0.0.1:9297`, point your SDK clients at it, and calls to IAM, Lambda, DynamoDB, SQS, and Step Functions run locally without an AWS account.

Wait, why write a TypeScript BFS model checker instead of pulling in TLA+ or XState? For a finite single-execution workflow, ~300 lines of plain TypeScript gives us exhaustive breadth-first path discovery (`19` distinct states, `6` terminal paths), invariant checking, trace verification, and a coverage attestation in `0.12ms` with no JVM, no `.dot` regex parsing, and no duplicate runtime statechart library.

Here is how the repository separates workflow code (`src/`) from readable test building blocks (`tests/helpers/`):

| File | Role | What it owns |
|---|---|---|
| `src/order_workflow.asl.json` | Workflow source | Single 14-state Step Functions ASL definition |
| `src/handlers/validate-order.ts` | Lambda source | External TypeScript handler (`InvalidOrderError` validation) |
| `tests/helpers/model-checker.ts` | Proof building block | Pure TypeScript BFS prover, 5 invariants, trace verifier, and coverage attestation |
| `tests/helpers/emulator.ts` | Setup building block | Starts AWS Emulator, bundles the Lambda zip, and provisions AWS resources |
| `tests/helpers/step-functions.ts` | Runner building block | Seeds DynamoDB, drives `StartExecution` and SQS callbacks, and reads side effects |

No shell scripts to source environment variables, no Java runtime, and no `MockConfigFile.json` (Step Functions Local's static mock file).

![Architecture overview of AWS Emulator Step Functions verification with TypeScript and Bun](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/architecture-overview.png)

## Our example

The project is in the [aws-emulator-stepfunctions-xstate-testing](https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing) repository:

```plaintext
aws-emulator-stepfunctions-xstate-testing/
├── src/
│   ├── handlers/
│   │   └── validate-order.ts
│   └── order_workflow.asl.json
├── tests/
│   ├── helpers/
│   │   ├── model-checker.ts
│   │   ├── emulator.ts
│   │   └── step-functions.ts
│   └── order-workflow.test.ts
├── assets/
│   ├── architecture-overview.png
│   └── order-saga-workflow.png
├── docker/
│   └── Dockerfile
├── POST.md
├── README.md
├── package.json
└── tsconfig.json
```

The workflow models a single 14-state order saga in `src/order_workflow.asl.json`, written in Amazon States Language (ASL, the JSON format Step Functions uses to define workflows):

![14-state Order Saga workflow diagram in Excalidraw style](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/order-saga-workflow.png)

```plaintext
ValidateOrder (TypeScript Lambda via lambda:invoke)
  ├── [InvalidOrderError] -> RejectInvalidOrder
  └── RecordOrder (DynamoDB PutItem, attribute_not_exists conditional check)
        ├── [ConditionalCheckFailed] -> RejectDuplicate
        └── AuthorizePayment (SQS .waitForTaskToken)
              ├── [PaymentDeclined] -> MarkPaymentFailed -> FailPayment
              └── MarkPaid -> ReserveInventory (SQS .waitForTaskToken)
                    ├── [InventoryUnavailable] -> RefundPayment -> MarkRefunded -> FailInventory
                    └── MarkConfirmed -> OrderSucceeded
```

`ValidateOrder` invokes our external TypeScript handler in `src/handlers/validate-order.ts`:

```ts
export class InvalidOrderError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidOrderError";
  }
}

export async function handler(event: ValidateOrderEvent) {
  if (!event.orderId || event.amount <= 0) {
    throw new InvalidOrderError("Order amount must be greater than zero.");
  }
  return { valid: true, orderId: event.orderId };
}
```

Two downstream states (`AuthorizePayment` and `ReserveInventory`) use `.waitForTaskToken`. That suffix tells Step Functions to send an SQS message carrying a `taskToken` and pause the execution until an external worker (here `tests/helpers/step-functions.ts`) replies with `SendTaskSuccess` or `SendTaskFailure`.

## Step 1: Explore every reachable state in TypeScript

In `tests/helpers/model-checker.ts`, `exploreAllPaths()` runs a breadth-first search from the 4 input combinations (`orderExists` in `{false, true}` and `amount` in `{0, 100}`). At every reachable state, it checks five safety invariants:

- `NoConfirmedWithoutValidationPaymentAndInventory`
- `RefundedOnInventoryFailure`
- `NoRefundWhenPaymentNotAuthorized`
- `InvalidAmountNeverWritesDynamoDB`
- `DuplicateDoesNotOverwriteLedger`

```ts
{
  name: "RefundedOnInventoryFailure",
  check: (s) =>
    s.pc !== "FailInventory" ||
    (s.ledger === "REFUNDED" &&
      s.paymentAuthorized &&
      !s.inventoryReserved &&
      s.refundSent &&
      s.failureError === "InventoryUnavailable"),
}
```

It also throws if any non-terminal state has zero outgoing transitions (deadlock check). In `0.12ms`, `exploreAllPaths()` visits `19` distinct states and returns all **6** reachable terminal paths:

1. `exists=false_amt=0_pay=NONE_inv=NONE` (`ValidateOrder -> RejectInvalidOrder`)
2. `exists=true_amt=0_pay=NONE_inv=NONE` (`ValidateOrder -> RejectInvalidOrder`, DynamoDB keeps `EXISTING`)
3. `exists=false_amt=100_pay=DECLINE_inv=NONE` (`... -> MarkPaymentFailed -> FailPayment`)
4. `exists=false_amt=100_pay=SUCCEED_inv=SUCCEED` (`... -> MarkConfirmed -> OrderSucceeded`)
5. `exists=false_amt=100_pay=SUCCEED_inv=UNAVAILABLE` (`... -> RefundPayment -> MarkRefunded -> FailInventory`)
6. `exists=true_amt=100_pay=NONE_inv=NONE` (`ValidateOrder -> RecordOrder -> RejectDuplicate`)

## Step 2: Start AWS Emulator and provision the workflow

AWS does not publish a prebuilt Docker image for AWS Emulator. `docker/Dockerfile` builds one from Amazon Linux 2023 and the official RPM (`aarch64` on Apple Silicon, `x86_64` on Intel/AMD), following the [Docker guide](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-docker.html):

```dockerfile
FROM public.ecr.aws/amazonlinux/amazonlinux:2023-minimal

ARG RPM_ARCH=aarch64
ADD https://downloads.aws.com/aws-emulator/packages/aws-emulator/LTS/latest/aws-emulator-${RPM_ARCH}.rpm /tmp/aws-emulator.rpm
RUN rpm -i /tmp/aws-emulator.rpm && rm -f /tmp/aws-emulator.rpm \
  && mkdir -p /home/emulator && chown 1000 /home/emulator

USER 1000
ENV HOME=/home/emulator EMULATOR_BIND_ADDRESS=0.0.0.0
ENTRYPOINT ["aws-emulator"]
```

You do not have to build the image or export credentials by hand. `createEmulatorClients()` in `tests/helpers/emulator.ts` handles it:

1. Checks `https://127.0.0.1:9297/__admin/health` using `~/.aws/emulator/9297/ca.pem`.
2. If the emulator is not running, builds `aws-emulator:latest` for your CPU architecture if missing, mounts `~/.aws/emulator` into the container, starts it on `127.0.0.1:9297` with `--telemetry off`, and waits for `/__admin/health`. On startup, the container writes its self-signed `ca.pem` and `emulator_credentials` into that mounted folder.
3. Reads `emulator_credentials` and `ca.pem`, and configures `IAMClient`, `LambdaClient`, `DynamoDBClient`, `SQSClient`, and `SFNClient` with `disableHostPrefix: true`.

The `disableHostPrefix: true` flag stops AWS SDK v3 from prepending prefixes to `127.0.0.1` on Step Functions operations like `StartSyncExecution` (which would otherwise look up `sync-127.0.0.1` and fail to resolve).

Next, `provisionOrderWorkflow()` in `tests/helpers/emulator.ts` bundles `src/handlers/validate-order.ts` with `Bun.build` (`target: "node"`), zips it with `fflate`, deploys it as a `nodejs22.x` Lambda (waiting for `Active` via `waitUntilFunctionActiveV2`), creates a DynamoDB table (waiting for `ACTIVE`), creates three SQS queues (`payment`, `inventory`, `refund`), attaches a scoped IAM execution role, and creates the `STANDARD` state machine from `src/order_workflow.asl.json`.

## Step 3: Execute every path and verify traces as building blocks

In `tests/order-workflow.test.ts`, each test composes four readable building blocks from `tests/helpers/step-functions.ts` and `tests/helpers/model-checker.ts`:

```ts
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
```

`verifyExecutionTrace()` replays every `StateEntered` event from `GetExecutionHistory` against `nextStates()` and checks every invariant along the way. Two negative tests prove that `verifyExecutionTrace()` throws on illegal transitions (like skipping `RefundPayment`) and on incomplete non-terminal traces.

Finally, `buildCoverageAttestation()` checks that **100% of the 14 ASL states** and **100% of the 6 model paths** were executed and verified, writing `.cache/verification-attestation.json` with a SHA-256 digest of `src/order_workflow.asl.json`.

## Run everything in one command

With Docker running and Bun installed (and no Java, AWS account, or environment setup):

```bash
bun run verify
```

This runs `bun install`, `tsc --noEmit`, proves invariants across all 19 reachable model states, executes all 6 paths on AWS Emulator, verifies every `GetExecutionHistory` trace, and prints the attestation:

```plaintext
$ bun install && bun run typecheck && bun test --timeout 120000
bun install v1.4.5 (a7733435c)

Checked 39 installs across 40 packages (no changes) [3.00ms]
$ tsc --noEmit
bun test v1.4.5 (a7733435c)

tests/order-workflow.test.ts:
✓ Exhaustive Step Functions verification on AWS Emulator > Step 1: Model checker proves invariants across all reachable states [0.12ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=0_pay=NONE_inv=NONE [588.43ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=DECLINE_inv=NONE [579.84ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=SUCCEED_inv=SUCCEED [571.52ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=SUCCEED_inv=UNAVAILABLE [591.68ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=true_amt=0_pay=NONE_inv=NONE [575.10ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=true_amt=100_pay=NONE_inv=NONE [549.78ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 3: Rejects illegal trace skipping RefundPayment [0.34ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 3: Rejects incomplete non-terminal trace [0.11ms]

=== Verification Attestation ===
{
  "generatedAt": "2026-12-09T06:28:58.123Z",
  "aslSha256": "8c7dbc69c4c87179be2340cdaabb8145e89326a062664c12414f88bf800dc59f",
  "modelCheck": {
    "distinctStates": 19,
    "invariantsChecked": [
      "NoConfirmedWithoutValidationPaymentAndInventory",
      "RefundedOnInventoryFailure",
      "NoRefundWhenPaymentNotAuthorized",
      "InvalidAmountNeverWritesDynamoDB",
      "DuplicateDoesNotOverwriteLedger"
    ],
    "passed": true
  },
  "coverage": {
    "totalAslStates": 14,
    "coveredAslStates": [
      "AuthorizePayment",
      "FailInventory",
      "FailPayment",
      "MarkConfirmed",
      "MarkPaid",
      "MarkPaymentFailed",
      "MarkRefunded",
      "OrderSucceeded",
      "RecordOrder",
      "RefundPayment",
      "RejectDuplicate",
      "RejectInvalidOrder",
      "ReserveInventory",
      "ValidateOrder"
    ],
    "stateCoveragePercent": 100,
    "totalPaths": 6,
    "executedPaths": 6,
    "pathCoveragePercent": 100
  }
}
✓ Exhaustive Step Functions verification on AWS Emulator > Step 4: Attests 100% ASL state and path coverage [1.58ms]

 10 pass
 0 fail
 43 expect() calls
Ran 10 tests across 1 file. [6.74s]
```

## The sharp edges

**Wait for DynamoDB `ACTIVE` and Lambda `Active` after creation:** AWS Emulator starts new DynamoDB tables in `CREATING` and new Lambda functions in `Pending`. Immediate calls fail with `ResourceNotFoundException` or `ResourceConflictException` until you call `waitUntilTableExists(...)` and `waitUntilFunctionActiveV2(...)` (also note AWS Emulator runs Python and Node.js Lambda runtimes, not custom `provided.al2023` runtimes).

**Everything lives in memory:** Stopping the AWS Emulator container wipes IAM roles, Lambda functions, DynamoDB tables, SQS queues, and Step Functions executions, and rotates `ca.pem` and `emulator_credentials` on the next start. That works well for isolated CI runs, not for persistent state.

**Keep `127.0.0.1` as the emulator host:** The emulator binds to `127.0.0.1:9297` and signs `ca.pem` for that address. Switching to `localhost` also trips virtual-host rewrites in AWS SDK v3 if you add S3 later.

**Check `aws/aws-emulator` `issues/things-that-do-not-work/` before adding complex ASL features:** As of November 2026, `Credentials.RoleArn` on a Task, Activity tasks inside `Map`/`Parallel`, and `Catch` on `States.Timeout` have documented gaps in AWS Emulator.

**Set `ResultPath` explicitly on Lambda, DynamoDB, and SQS tasks:** Omitting `ResultPath` replaces the state input payload (`$`) with the task response and drops `$.orderId` and `$.amount` for downstream states.

**Do not treat AWS Emulator as an IAM security test:** `tests/helpers/emulator.ts` attaches scoped execution roles for API parity, but AWS documents that AWS Emulator should not be used to test security boundaries. Test least-privilege IAM policies against real AWS.

## Trade-offs

**Positives**

- Single command (`bun run verify`) runs TypeScript BFS model checking, AWS Emulator execution, trace verification, and coverage attestation with zero JVM tooling.
- `tests/` stays small and readable as four building blocks (`model-checker.ts`, `emulator.ts`, `step-functions.ts`, `order-workflow.test.ts`).
- 100% of the 14 ASL states and 100% of the 6 reachable paths are exercised and attested against the `src/order_workflow.asl.json` SHA-256 hash.

**Negatives**

- A 300-line TypeScript BFS checker does not give you TLA+'s temporal fairness operators or symmetry reduction for large concurrent multi-actor systems.
- State names in `tests/helpers/model-checker.ts` and `src/order_workflow.asl.json` must stay aligned, renaming one fails `buildCoverageAttestation()`.
- `tests/helpers/step-functions.ts` assumes sequential runs per provisioned workflow so SQS `ReceiveMessage` polling does not hide another execution's callbacks.

## What I tested, and what I did not

I tested a single 14-state `STANDARD` Step Functions workflow invoking an external `nodejs22.x` TypeScript Lambda (`arn:aws:states:::lambda:invoke`), DynamoDB conditional writes (`PutItem` and `UpdateItem`), SQS `.waitForTaskToken` callbacks, exhaustive BFS checking across `19` distinct states, and trace verification using Bun 1.4.5, Docker, and AWS Emulator on macOS arm64.

I did not test `EXPRESS` workflows, `Map` or `Parallel` states, `provided.al2023` Lambda runtimes, least-privilege IAM enforcement on real AWS, or concurrent executions racing on the same `orderId`.

## Wrapping up

You do not need a sandbox AWS account, static mock files, or a separate JVM model checker to verify finite Step Functions workflows thoroughly.

Writing the BFS state-space prover directly in TypeScript keeps every test helper readable, runs all reachable paths against real emulated Lambda, DynamoDB, SQS, and Step Functions services, and outputs a verifiable 100% coverage attestation in one command.

If you try this setup with AWS Emulator and Bun in CI, let me know in the comments what worked and which Step Functions edges you hit.

To clone and run everything in one step:

```bash
git clone https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing.git
cd aws-emulator-stepfunctions-xstate-testing
bun run verify
```
