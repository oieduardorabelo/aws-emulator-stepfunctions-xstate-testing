# Exhaustive Step Functions Verification with AWS Emulator and TLA+

*How to use TLA+ and TLC to explore every reachable path of an AWS Step Functions order saga, run every path on AWS Emulator with a TypeScript Lambda, DynamoDB, and SQS, and emit a 100% state and path coverage attestation in one command.*

Suppose you write an order fulfillment workflow in AWS Step Functions. It validates the order with a TypeScript Lambda function, writes an order to DynamoDB, waits for a payment callback over SQS, reserves inventory, and refunds the payment if inventory fails.

Then you write one or two tests against mocked JSON responses. They pass, so you ship it... right?

Weeks later, a duplicate `orderId` slips in, or inventory fails *after* payment succeeded and a missing `Catch` leaves DynamoDB saying `PAID` for a cancelled order.

You can hand-pick a few tests, or you can model the workflow in **TLA+**, let **TLC** find every reachable path, run all of them on **[AWS Emulator](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-emulator-now-available/)**, and prove that every `GetExecutionHistory` trace matches the spec.

This guide walks you through the setup. We model a 14-state order saga in TLA+, extract every terminal path with TLC, execute each path live on AWS Emulator, validate the execution histories back through TLC, and output a formal verification attestation.

## AWS Emulator and TLA+ in one minute

**[AWS Emulator](https://github.com/aws/aws-emulator)** is a local, in-memory AWS API emulator from AWS, built from the same Smithy models (AWS's service schema language) as the AWS SDKs. You run it on `127.0.0.1:9297`, point your SDK clients at it, and calls to IAM, Lambda, DynamoDB, SQS, and Step Functions run locally without an AWS account.

**TLA+** is a formal specification language for state machines and distributed systems. **TLC** is its model checker, which explores every reachable state and checks safety invariants and liveness (`EventuallyTerminates`) before any test touches AWS resources.

Here is how the repository separates workflow code (`src/`), formal specification (`spec/`), and test harness boilerplate (`tests/helpers/`):

| File | Role | What it owns |
|---|---|---|
| `src/order_workflow.asl.json` | Workflow source | Single 14-state Step Functions ASL definition |
| `src/handlers/validate-order.ts` | Lambda source | External TypeScript handler (`InvalidOrderError` validation) |
| `spec/OrderWorkflow.tla` | Formal spec | State machine, 6 safety invariants, and `EventuallyTerminates` liveness |
| `spec/TraceValidator.tla` | Formal oracle | Proves an observed Step Functions execution trace matches `OrderWorkflow.tla` |
| `tests/helpers/emulator.ts` | Test boilerplate | Starts AWS Emulator, bundles the Lambda zip, and provisions AWS resources |
| `tests/helpers/tlc.ts` | Test boilerplate | Runs TLC model checks, parses `states.dot`, validates traces, and writes the attestation |
| `tests/helpers/runner.ts` | Test boilerplate | Drives `StartExecution`, replies to SQS `.waitForTaskToken` callbacks, and reads DynamoDB and SQS |

No duplicate TypeScript state machine, no shell scripts to source environment variables, and no `MockConfigFile.json` (Step Functions Local's static mock file).

![Architecture overview of AWS Emulator Step Functions formal verification with TLA+ and Bun](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/architecture-overview.png)

## Our example

The project is in the [aws-emulator-stepfunctions-xstate-testing](https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing) repository:

```plaintext
aws-emulator-stepfunctions-xstate-testing/
├── src/
│   ├── handlers/
│   │   └── validate-order.ts
│   └── order_workflow.asl.json
├── spec/
│   ├── OrderWorkflow.tla
│   ├── OrderWorkflow.cfg
│   └── TraceValidator.tla
├── tests/
│   ├── helpers/
│   │   ├── emulator.ts
│   │   ├── runner.ts
│   │   └── tlc.ts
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

Two downstream states (`AuthorizePayment` and `ReserveInventory`) use `.waitForTaskToken`. That suffix tells Step Functions to send an SQS message carrying a `taskToken` and pause the execution until an external worker (here `tests/helpers/runner.ts`) replies with `SendTaskSuccess` or `SendTaskFailure`.

## Step 1: Model the workflow and prove invariants in TLA+

In `spec/OrderWorkflow.tla`, `States` matches the 14 ASL state names 1:1. `Init` explores every input combination (`orderExists \in BOOLEAN` and `amount \in {0, ValidAmount}`), and actions branch on Lambda validation, DynamoDB conditional writes, payment outcomes, and inventory outcomes.

`spec/OrderWorkflow.cfg` asks TLC to prove `TypeOK`, five domain safety invariants, and `EventuallyTerminates`:

- `NoConfirmedWithoutValidationPaymentAndInventory`
- `RefundedOnInventoryFailure`
- `NoRefundWhenPaymentNotAuthorized`
- `InvalidAmountNeverWritesDynamoDB`
- `DuplicateDoesNotOverwriteLedger`

```tla
RefundedOnInventoryFailure ==
    (pc = "FailInventory") =>
        (ledger = "REFUNDED" /\ paymentAuthorized /\ ~inventoryReserved /\ refundSent /\ failureError = "InventoryUnavailable")
```

When `runTlcModelCheck()` in `tests/helpers/tlc.ts` runs `tlc2.TLC`, it dumps the state graph to `.cache/states.dot` (`25` states generated, `19` distinct states) and extracts all **6** reachable initial-to-terminal paths:

1. `exists=false_amt=0_pay=NONE_inv=NONE` (`ValidateOrder -> RejectInvalidOrder`)
2. `exists=true_amt=0_pay=NONE_inv=NONE` (`ValidateOrder -> RejectInvalidOrder`, DynamoDB keeps `EXISTING`)
3. `exists=false_amt=100_pay=DECLINE_inv=NONE` (`... -> MarkPaymentFailed -> FailPayment`)
4. `exists=false_amt=100_pay=SUCCEED_inv=SUCCEED` (`... -> MarkConfirmed -> OrderSucceeded`)
5. `exists=false_amt=100_pay=SUCCEED_inv=UNAVAILABLE` (`... -> RefundPayment -> MarkRefunded -> FailInventory`)
6. `exists=true_amt=100_pay=NONE_inv=NONE` (`ValidateOrder -> RecordOrder -> RejectDuplicate`)

If you do not have Java installed locally, `tests/helpers/tlc.ts` downloads `tla2tools.jar` once into `.cache/` and runs TLC inside `eclipse-temurin:21-jre-alpine` in Docker.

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

Next, `provisionOrderWorkflow()` in `tests/helpers/emulator.ts` bundles `src/handlers/validate-order.ts` with `Bun.build` (`target: "node"`), deploys it as a `nodejs22.x` Lambda (waiting for `Active` via `waitUntilFunctionActiveV2`), creates a DynamoDB table (waiting for `ACTIVE`), creates three SQS queues (`payment`, `inventory`, `refund`), attaches a scoped IAM execution role, and creates the `STANDARD` state machine from `src/order_workflow.asl.json`.

## Step 3: Validate AWS Emulator traces with TLC and emit an attestation

In `tests/helpers/runner.ts`, `runTlaScenario()` runs each TLC-discovered path on AWS Emulator, paginates `GetExecutionHistory`, extracts the `StateEntered` sequence, and passes it to `validateTraceWithTlc()`.

Inside `spec/TraceValidator.tla`, TLC checks the real execution history step by step against `OrderWorkflow.tla`:

```tla
TraceNext ==
    /\ idx < Len(ExpectedTrace)
    /\ Next
    /\ pc' = ExpectedTrace[idx + 1]
    /\ idx' = idx + 1

TraceDone ==
    /\ idx = Len(ExpectedTrace)
    /\ pc \in TerminalStates
    /\ UNCHANGED <<vars, idx>>
```

Two negative tests in `tests/order-workflow.test.ts` verify that `TraceValidator.tla` rejects an illegal jump (skipping `RefundPayment`) and rejects an incomplete trace that stops before a terminal state.

Finally, `writeVerificationAttestation()` checks that **100% of the 14 ASL states** and **100% of the 6 TLC paths** were executed and validated, writing `.cache/verification-attestation.json` with SHA-256 digests of both `OrderWorkflow.tla` and `order_workflow.asl.json`.

## Run everything in one command

With Docker running and Bun installed (and no AWS account or environment setup):

```bash
bun run verify
```

This runs `bun install`, `tsc --noEmit`, runs TLC model checking, executes all 6 paths on AWS Emulator, validates every trace back through TLC, and prints the attestation:

```plaintext
$ bun install && bun run typecheck && bun test --timeout 180000
bun install v1.4.5 (a7733435c)

Checked 39 installs across 40 packages (no changes) [3.00ms]
$ tsc --noEmit
bun test v1.4.5 (a7733435c)

tests/order-workflow.test.ts:
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC proves all invariants and liveness across OrderWorkflow.tla [0.63ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=false_amt=0_pay=NONE_inv=NONE [865.22ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=false_amt=100_pay=DECLINE_inv=NONE [836.91ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=false_amt=100_pay=SUCCEED_inv=SUCCEED [824.93ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=false_amt=100_pay=SUCCEED_inv=UNAVAILABLE [838.13ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=true_amt=0_pay=NONE_inv=NONE [801.45ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC path: exists=true_amt=100_pay=NONE_inv=NONE [829.14ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC TraceValidator rejects an illegal trace skipping RefundPayment [252.08ms]
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > TLC TraceValidator rejects an incomplete non-terminal trace [260.80ms]

=== Formal Verification Attestation ===
{
  "generatedAt": "2026-12-09T06:22:25.350Z",
  "specSha256": "9e4eb05c541da35dd71ae65ca8564379bc9e6d7237cb8c5d017999dceb0e55b7",
  "aslSha256": "8c7dbc69c4c87179be2340cdaabb8145e89326a062664c12414f88bf800dc59f",
  "tlcModelCheck": {
    "statesGenerated": 25,
    "distinctStates": 19,
    "invariantsChecked": [
      "TypeOK",
      "NoConfirmedWithoutValidationPaymentAndInventory",
      "RefundedOnInventoryFailure",
      "NoRefundWhenPaymentNotAuthorized",
      "InvalidAmountNeverWritesDynamoDB",
      "DuplicateDoesNotOverwriteLedger"
    ],
    "livenessChecked": [
      "EventuallyTerminates"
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
    "totalTlcPaths": 6,
    "executedPaths": 6,
    "pathCoveragePercent": 100
  },
  "traceValidationsPassed": 6
}
✓ Exhaustive TLA+ + AWS Emulator Step Functions verification > Attests 100% ASL state coverage and 100% TLC path coverage [0.47ms]

 10 pass
 0 fail
 37 expect() calls
Ran 10 tests across 1 file. [9.04s]
```

## The sharp edges

**Wait for DynamoDB `ACTIVE` and Lambda `Active` after creation:** AWS Emulator starts new DynamoDB tables in `CREATING` and new Lambda functions in `Pending`. Immediate calls fail with `ResourceNotFoundException` or `ResourceConflictException` until you call `waitUntilTableExists(...)` and `waitUntilFunctionActiveV2(...)` (also note AWS Emulator runs Python and Node.js Lambda runtimes, not custom `provided.al2023` runtimes).

**Everything lives in memory:** Stopping the AWS Emulator container wipes IAM roles, Lambda functions, DynamoDB tables, SQS queues, and Step Functions executions, and rotates `ca.pem` and `emulator_credentials` on the next start. That works well for isolated CI runs, not for persistent state.

**Keep `127.0.0.1` as the emulator host:** The emulator binds to `127.0.0.1:9297` and signs `ca.pem` for that address. Switching to `localhost` also trips virtual-host rewrites in AWS SDK v3 if you add S3 later.

**TLC `states.dot` escapes conjunctions with double backslashes:** Each line inside a TLC `.dot` node label starts with `/\\ ` rather than `/\ `, and `TraceDone` must require `pc \in TerminalStates` so TLC deadlocks on truncated traces.

**Check `aws/aws-emulator` `issues/things-that-do-not-work/` before adding complex ASL features:** As of November 2026, `Credentials.RoleArn` on a Task, Activity tasks inside `Map`/`Parallel`, and `Catch` on `States.Timeout` have documented gaps in AWS Emulator.

**Set `ResultPath` explicitly on Lambda, DynamoDB, and SQS tasks:** Omitting `ResultPath` replaces the state input payload (`$`) with the task response and drops `$.orderId` and `$.amount` for downstream states.

**Do not treat AWS Emulator as an IAM security test:** `tests/helpers/emulator.ts` attaches scoped execution roles for API parity, but AWS documents that AWS Emulator should not be used to test security boundaries. Test least-privilege IAM policies against real AWS.

## Trade-offs

**Positives**

- Single command (`bun run verify`) runs TLC model checking, AWS Emulator execution, trace validation, and coverage attestation.
- No duplicate TypeScript state machine, TLA+ is the single formal model and `src/order_workflow.asl.json` is the system under test.
- 100% of the 14 ASL states and 100% of the 6 TLC paths are exercised and attested against SHA-256 hashes of the spec and ASL.

**Negatives**

- TLC adds a JVM dependency (`java` locally, or `eclipse-temurin:21-jre-alpine` in Docker) plus `tla2tools.jar`.
- First run builds the AWS Emulator Docker image and downloads `tla2tools.jar` into `.cache/`.
- State names in `spec/OrderWorkflow.tla` and `src/order_workflow.asl.json` must stay aligned, renaming one breaks trace validation.
- `tests/helpers/runner.ts` assumes sequential runs per provisioned workflow so SQS `ReceiveMessage` polling does not hide another execution's callbacks.

## What I tested, and what I did not

I tested a single 14-state `STANDARD` Step Functions workflow invoking an external `nodejs22.x` TypeScript Lambda (`arn:aws:states:::lambda:invoke`), DynamoDB conditional writes (`PutItem` and `UpdateItem`), SQS `.waitForTaskToken` callbacks, TLC model checking (`19` distinct states), and TLC trace validation using Bun 1.4.5, Eclipse Adoptium 21, Docker, and AWS Emulator on macOS arm64.

I did not test `EXPRESS` workflows, `Map` or `Parallel` states, `provided.al2023` Lambda runtimes, least-privilege IAM enforcement on real AWS, or concurrent executions racing on the same `orderId`.

## Wrapping up

You do not need a sandbox AWS account or static mock files to verify Step Functions workflows thoroughly.

Putting TLA+ in front of AWS Emulator lets TLC prove your invariants and enumerate every reachable path, runs every path against real emulated Lambda, DynamoDB, SQS, and Step Functions services, and produces a verifiable coverage attestation in one command.

If you try this setup with AWS Emulator and TLA+ in CI, let me know in the comments what worked and which Step Functions edges you hit.

To clone and run everything in one step:

```bash
git clone https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing.git
cd aws-emulator-stepfunctions-xstate-testing
bun run verify
```
