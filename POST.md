# End-to-End Testing AWS Step Functions with AWS Emulator and XState

*How to test an AWS Step Functions order saga locally on AWS Emulator, check every execution history with XState v5 in one command, and the sharp edges I hit along the way.*

Suppose you write an order fulfillment workflow in AWS Step Functions. It writes an order to DynamoDB, waits for a payment callback over SQS, reserves inventory, and refunds the payment if inventory fails.

Then you write one happy-path test against mocked JSON responses. It passes, so you ship it... right?

Weeks later, a duplicate `orderId` slips in. Or inventory fails *after* payment succeeded, and a missing `Catch` leaves DynamoDB saying `PAID` for a cancelled order.

You can test those cases against real AWS, or run them locally in seconds with **[AWS Emulator](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-emulator-now-available/)** and check every execution history with **XState v5**.

This guide walks you through the setup. We build a small Step Functions order saga, auto-start AWS Emulator in Docker from TypeScript, run four explicit scenarios end-to-end with one command, and check each `GetExecutionHistory` trace against XState.

## AWS Emulator and XState in one minute

**[AWS Emulator](https://github.com/aws/aws-emulator)** is a local, in-memory AWS API emulator from AWS, built from the same Smithy models (AWS's service schema language) as the AWS SDKs. You run it on `127.0.0.1:9297`, point your SDK clients at it, and calls to IAM, DynamoDB, SQS, and Step Functions run locally without an AWS account.

**XState v5** is a TypeScript statechart library. Here it acts as our state machine ruleset: after Step Functions finishes a run in AWS Emulator, we replay its `GetExecutionHistory` states (the ordered log of entered states from the Step Functions API) through `transition()` and check that key invariants still hold.

Why keep XState in the loop when `bun test` already checks the final DynamoDB row and SQS queue? Because `bun test` checks *what* ended up in AWS resources, while XState checks *how* the execution got there, catching an accidental workflow edit that skips `MarkPaid` or `RefundPayment` or leaves a trace incomplete.

Here is how the repository separates workflow code (`src/`) from test harness boilerplate (`tests/helpers/`):

| File | Role | What it owns |
|---|---|---|
| `src/order_workflow.asl.json` | Workflow source | Step Functions state machine definition (`Choice`, `Catch`, callbacks) |
| `src/order-machine.ts` | Workflow spec | XState v5 state machine and 4 safety invariants |
| `tests/helpers/emulator.ts` | Test boilerplate | Auto-starts AWS Emulator in Docker and provisions IAM, DynamoDB, SQS, and Step Functions |
| `tests/helpers/runner.ts` | Test boilerplate | Drives `StartExecution`, replies to SQS `.waitForTaskToken` callbacks, and reads DynamoDB/SQS |
| `tests/helpers/trace-verifier.ts` | Test boilerplate | Extracts `GetExecutionHistory` events and replays them through XState |

No shell scripts to source environment variables, and no manual `MockConfigFile.json` (Step Functions Local's static mock file).

![Architecture overview of AWS Emulator Step Functions testing with XState and Bun](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/architecture-overview.png)

## Our example

The entire project is in the [aws-emulator-stepfunctions-xstate-testing](https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing) repository:

```plaintext
aws-emulator-stepfunctions-xstate-testing/
├── src/
│   ├── order_workflow.asl.json
│   └── order-machine.ts
├── tests/
│   ├── helpers/
│   │   ├── emulator.ts
│   │   ├── runner.ts
│   │   └── trace-verifier.ts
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

The workflow models a 12-state order saga in `src/order_workflow.asl.json`, written in Amazon States Language (ASL, the JSON format Step Functions uses to define workflows):

![12-state Order Saga workflow diagram in Excalidraw style](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/order-saga-workflow.png)

```plaintext
RecordOrder (DynamoDB PutItem, attribute_not_exists conditional check)
  ├── [ConditionalCheckFailed] -> RejectDuplicate
  └── AuthorizePayment (SQS .waitForTaskToken)
        ├── [PaymentDeclined] -> MarkPaymentFailed -> FailPayment
        └── MarkPaid -> ReserveInventory (SQS .waitForTaskToken)
              ├── [InventoryUnavailable] -> RefundPayment -> MarkRefunded -> FailInventory
              └── MarkConfirmed -> OrderSucceeded
```

Two states (`AuthorizePayment` and `ReserveInventory`) use `.waitForTaskToken`. That suffix tells Step Functions to send an SQS message carrying a unique `taskToken` and pause the execution until an external worker (here simulated by `tests/helpers/runner.ts`) replies with `SendTaskSuccess` or `SendTaskFailure`.

## The four scenarios we test

`tests/order-workflow.test.ts` spells out four scenarios:

| Scenario | Setup / Callbacks | Expected status | Expected DynamoDB `status` | SQS refunds |
|---|---|---|---|---|
| 1. Happy path | Payment `SUCCEED`, Inventory `SUCCEED` | `SUCCEEDED` | `CONFIRMED` | `0` |
| 2. Payment declined | Payment `DECLINE` | `FAILED` (`PaymentDeclined`) | `FAILED` | `0` |
| 3. Inventory unavailable | Payment `SUCCEED`, Inventory `UNAVAILABLE` | `FAILED` (`InventoryUnavailable`) | `REFUNDED` | `1` |
| 4. Duplicate order | Pre-seed `orderId` in DynamoDB (`EXISTING`) | `FAILED` (`DuplicateOrder`) | `EXISTING` | `0` |

Those four runs cover every state in `src/order_workflow.asl.json`.

## Step 1: Auto-start AWS Emulator and provision the workflow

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

You do not have to build the image or export credentials by hand. `createEmulatorClients()` in `tests/helpers/emulator.ts` does it for you:

1. Checks `https://127.0.0.1:9297/__admin/health` using `~/.aws/emulator/9297/ca.pem`.
2. If the emulator is not running yet, detects `process.arch` (`aarch64` vs `x86_64`), builds `aws-emulator:latest` if missing, mounts `~/.aws/emulator` into the container, starts it on `127.0.0.1:9297` with `--telemetry off`, and waits for `/__admin/health`. On startup, the container generates its own self-signed `ca.pem` and `emulator_credentials` inside that mounted folder.
3. Reads `emulator_credentials` and `ca.pem`, and configures `IAMClient`, `DynamoDBClient`, `SQSClient`, and `SFNClient` with `disableHostPrefix: true`.

The `disableHostPrefix: true` flag prevents AWS SDK v3 from prepending prefixes to `127.0.0.1` on Step Functions operations like `StartSyncExecution` (which would otherwise look up `sync-127.0.0.1` and fail to resolve).

Next, `provisionOrderWorkflow()` in `tests/helpers/emulator.ts` creates an isolated DynamoDB table (waiting until it reaches `ACTIVE`), three SQS queues (`payment`, `inventory`, `refund`), an IAM execution role scoped to those table and queue ARNs, and the `STANDARD` state machine from `src/order_workflow.asl.json`.

## Step 2: Drive the workflow from TypeScript

In `tests/helpers/runner.ts`, `runOrderWorkflow()` walks through five steps for each test:

1. If `orderExists` is `true`, pre-seed DynamoDB with `status = "EXISTING"`.
2. Call `StartExecution` on AWS Emulator.
3. Poll the payment and inventory SQS queues for `.waitForTaskToken` messages and reply with `SendTaskSuccess` or `SendTaskFailure`.
4. Paginate `GetExecutionHistory`, extract the entered states, and verify the sequence through XState (`verifyTraceWithXState`).
5. Read the final DynamoDB row and SQS refund queue.

In `tests/order-workflow.test.ts`, each scenario reads like a checklist:

```ts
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
```

## Step 3: Verify execution histories with XState v5

In `src/order-machine.ts`, `orderWorkflowMachine` mirrors the 12 ASL states, with `RejectDuplicate`, `FailPayment`, `OrderSucceeded`, and `FailInventory` marked as `type: "final"`. It also defines four invariants:

- `NoConfirmedWithoutPaymentAndInventory`
- `RefundedOnInventoryFailure`
- `NoRefundWhenPaymentNotAuthorized`
- `DuplicateDoesNotOverwriteLedger`

```ts
{
  name: "RefundedOnInventoryFailure",
  check: (state, ctx) =>
    state !== "FailInventory" ||
    (ctx.ledger === "REFUNDED" &&
      ctx.paymentAuthorized &&
      !ctx.inventoryReserved &&
      ctx.refundSent &&
      ctx.failureError === "InventoryUnavailable"),
}
```

`verifyTraceWithXState()` in `tests/helpers/trace-verifier.ts` converts each `(from -> to)` state pair from `GetExecutionHistory` into an event via `inferEvent()` and steps through `transition(orderWorkflowMachine, snapshot, event)` purely in memory.

Watch out for one XState behaviour when using `transition()` as a verifier: by default, XState ignores events blocked by a guard and returns the exact same snapshot reference (`Object.is(next, snapshot) === true`).

`verifyTraceWithXState()` catches three classes of bugs:

1. `inferEvent()` throws on illegal state jumps (like skipping `RefundPayment` after an inventory failure).
2. `Object.is(next, snapshot)` throws when a guard rejects a path (like a duplicate `orderId` taking `RecordOrder -> AuthorizePayment`).
3. `snapshot.status !== "done"` throws if an execution stops early before reaching a final state.

## Run everything in one command

With Docker running and Bun installed (and no AWS account or manual environment setup):

```bash
bun run verify
```

That single command runs `bun install`, `tsc --noEmit`, builds and starts AWS Emulator if needed, and runs all four Step Functions scenarios plus the three XState verifier tests:

```plaintext
$ bun install && bun run typecheck && bun test --timeout 120000
bun install v1.4.5 (a7733435c)

Checked 39 installs across 40 packages (no changes) [19.00ms]
$ tsc --noEmit
bun test v1.4.5 (a7733435c)

tests/order-workflow.test.ts:
✓ Order Step Functions workflow on AWS Emulator > Scenario 1: Happy path confirms order in DynamoDB with no refund [621.64ms]
✓ Order Step Functions workflow on AWS Emulator > Scenario 2: Payment declined stops before inventory and marks order FAILED [564.08ms]
✓ Order Step Functions workflow on AWS Emulator > Scenario 3: Inventory unavailable triggers SQS refund and marks order REFUNDED [570.16ms]
✓ Order Step Functions workflow on AWS Emulator > Scenario 4: Duplicate orderId is rejected without overwriting existing DynamoDB item [535.50ms]
✓ Order Step Functions workflow on AWS Emulator > XState verifier catches a broken trace that skips RefundPayment [0.93ms]
✓ Order Step Functions workflow on AWS Emulator > XState guard rejects duplicate order taking new-order branch [0.29ms]
✓ Order Step Functions workflow on AWS Emulator > XState verifier rejects an incomplete trace that does not reach a final state [0.22ms]

 7 pass
 0 fail
 22 expect() calls
Ran 7 tests across 1 file. [4.62s]
```

The first run takes longer while Docker downloads the AL2023 RPM and builds `aws-emulator:latest`. Subsequent runs reuse the running container on `127.0.0.1:9297` and finish in a few seconds.

## The sharp edges

**Wait for DynamoDB `ACTIVE` after `CreateTable`:** AWS Emulator returns `TableStatus: "CREATING"` right after `CreateTableCommand` and rejects immediate `PutItem` or `GetItem` calls with `ResourceNotFoundException` until the table turns `ACTIVE`. Calling `waitUntilTableExists(...)` in `tests/helpers/emulator.ts` avoids that race.

**Everything lives in memory:** Stopping the AWS Emulator container wipes IAM roles, DynamoDB tables, SQS queues, and Step Functions executions, and rotates `ca.pem` and `emulator_credentials` on the next start. That is great for clean CI runs, not for persistent state.

**Keep `127.0.0.1` as the emulator host:** The emulator binds to `127.0.0.1:9297` and signs `ca.pem` for that address. Switching to `localhost` also trips virtual-host rewrites in AWS SDK v3 if you add S3 later.

**XState `transition()` is silent on guarded-out events:** Always check `Object.is(next, snapshot)` when validating execution histories, and verify `snapshot.status === "done"` so truncated traces fail.

**Check `aws/aws-emulator` `issues/things-that-do-not-work/` before adding complex ASL features:** As of November 2026, `Credentials.RoleArn` on a Task, Activity tasks inside `Map`/`Parallel`, and `Catch` on `States.Timeout` have documented gaps in AWS Emulator.

**Set `ResultPath` explicitly on DynamoDB and SQS tasks:** Omitting `ResultPath` replaces the state input payload (`$`) with the AWS API response and drops `$.orderId` and `$.amount` for downstream states.

**Do not treat AWS Emulator as an IAM security test:** `tests/helpers/emulator.ts` attaches a scoped execution role for API parity, but AWS documents that AWS Emulator should not be used to test security boundaries. Test least-privilege IAM policies against real AWS.

## Trade-offs

**Positives**

- Single command (`bun run verify`) with no manual Docker or shell setup.
- Four explicit scenarios that read like plain test cases, covering every ASL state.
- Zero static Step Functions `MockConfigFile.json`; DynamoDB conditional writes and SQS `.waitForTaskToken` callbacks run against real emulated endpoints.

**Negatives**

- First run builds the Docker image and downloads the Amazon Linux 2023 RPM.
- Unimplemented AWS operations return `501 Not Implemented`, so check support before leaning on newer APIs.
- State names in `orderWorkflowMachine` and `src/order_workflow.asl.json` must stay aligned; renaming one breaks trace verification.
- `tests/helpers/runner.ts` assumes sequential runs per provisioned workflow so SQS `ReceiveMessage` polling does not hide another execution's callbacks.

## What I tested, and what I did not

I tested a `STANDARD` Step Functions workflow with DynamoDB conditional writes (`PutItem` and `UpdateItem`), SQS `.waitForTaskToken` callbacks, and four scenarios using Bun 1.4.5, Docker, and AWS Emulator on macOS arm64.

I did not test `EXPRESS` workflows, `Map` or `Parallel` states, Lambda tasks, least-privilege IAM enforcement on real AWS, or concurrent executions racing on the same `orderId`.

## Wrapping up

You do not need a sandbox AWS account or static mock files to test Step Functions end-to-end.

With AWS Emulator in Docker, four tests in `bun test`, and an XState check on `GetExecutionHistory`, one command tests your data flow, callbacks, and compensation paths together.

If you try this setup with AWS Emulator and Bun in CI, let me know in the comments what worked and which Step Functions edges you hit.

To clone and run everything in one step:

```bash
git clone https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing.git
cd aws-emulator-stepfunctions-xstate-testing
bun run verify
```
