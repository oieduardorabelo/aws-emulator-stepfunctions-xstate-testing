# Exhaustive Step Functions Verification with AWS Emulator and XState

*How to simulate TLA+ and TLC for finite Step Functions workflows using XState v5, `@xstate/graph`, weak-fair termination checks, and AWS Emulator with a TypeScript Lambda, DynamoDB, and SQS in one command.*

Suppose you write an order fulfillment workflow in AWS Step Functions. It validates the order with a TypeScript Lambda function, writes an order to DynamoDB, waits for a payment callback over SQS, reserves inventory, and refunds the payment if inventory fails.

Then you write one or two tests against mocked JSON responses. They pass, so you ship it... right?

Weeks later, a duplicate `orderId` slips in, or inventory fails *after* payment succeeded and a missing `Catch` leaves DynamoDB saying `PAID` for a cancelled order.

You can hand-pick a few tests, or you can compile your real ASL file straight into **XState v5**, explore its entire state graph with **`@xstate/graph`**, verify invariants and temporal fairness in milliseconds, run all reachable paths on **[AWS Emulator](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-emulator-now-available/)**, and replay every `GetExecutionHistory` trace through XState's `transition()` function.

This guide walks you through the setup. We build a 14-state order saga with an external TypeScript Lambda, DynamoDB, and SQS, auto-start AWS Emulator in Docker, prove safety and weak-fair termination (`<>Terminal`) in TypeScript with XState, verify every execution history, and output a coverage attestation.

## Why XState + `@xstate/graph` works like TLA+ / TLC here

**[AWS Emulator](https://github.com/aws/aws-emulator)** is a local, in-memory AWS API emulator from AWS, built from the same Smithy models (AWS's service schema language) as the AWS SDKs. You run it on `127.0.0.1:9297`, point your SDK clients at it, and calls to IAM, Lambda, DynamoDB, SQS, and Step Functions run locally without an AWS account.

Why use XState v5 instead of writing TLA+ + TLC specs, or hand-rolling a BFS graph loop?

TLA+ gives you two main checks via TLC: **safety invariants** (bad states never happen) and **temporal liveness with fairness** (every execution eventually reaches termination under weak fairness, written `<>Terminal`). On a finite workflow graph, both are properties of the **graph runner**, not unique to TLA+'s language:

1. **`buildMachineFromAsl()` compiles `src/order_workflow.asl.json` into XState v5** (`StartAt`, `States`, `Next`, `Catch`, `Fail`, `Succeed`) and attaches domain task effects and invariants from your test oracle.
2. **`@xstate/graph` (`getAdjacencyMap`, `getSimplePaths`)** builds the exact reachable transition graph (`19` distinct states, `6` terminal paths) from the real ASL topology instead of duplicating states by hand or maintaining a manual BFS queue.
3. **`assertWeakFairTermination()`** runs a reverse reachability check over `getAdjacencyMap` to prove `<>Terminal` (every reachable state can still finish, zero deadlocks, and zero inescapable cycles).
4. **XState `transition()`** replays real AWS Emulator `GetExecutionHistory` state names step by step against the same ASL-backed machine.

Here is how the repository separates production workflow code (`src/`) from readable test building blocks (`tests/helpers/`):

| File | Role | What it owns |
|---|---|---|
| `src/order_workflow.asl.json` | Workflow source | Single 14-state Step Functions ASL definition |
| `src/domain/order-contract.ts` | Domain contract | Shared order statuses, error codes, and amount validation rule |
| `src/handlers/validate-order.ts` | Lambda source | Synchronous validation handler importing `order-contract.ts` |
| `src/handlers/process-refund.ts` | SQS Lambda source | SQS Event Source Mapping worker with `ReportBatchItemFailures`, DynamoDB `UpdateItem`, and `SendTaskSuccess` |
| `infra/main.tf` | Production IaC | Terraform stack deploying DynamoDB, SQS, IAM, Lambdas, Event Source Mapping, and Step Functions |
| `tests/helpers/model-checker.ts` | Proof building block | Compiles ASL into XState v5, `@xstate/graph` explorer, weak-fair termination, trace verifier, and attestation |
| `tests/helpers/emulator.ts` | Setup building block | Starts AWS Emulator, bundles Lambda zips, and runs `terraform apply` against the emulator |
| `tests/helpers/step-functions.ts` | Runner building block | Seeds DynamoDB, drives `StartExecution` and SQS callbacks, and reads side effects |

No shell scripts to source environment variables, and no `MockConfigFile.json` (Step Functions Local's static mock file).

![Architecture overview of AWS Emulator Step Functions verification with TypeScript and Bun](https://raw.githubusercontent.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing/main/assets/architecture-overview.png)

## Our example

The project is in the [aws-emulator-stepfunctions-xstate-testing](https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing) repository:

```plaintext
aws-emulator-stepfunctions-xstate-testing/
├── src/
│   ├── domain/
│   │   └── order-contract.ts
│   ├── handlers/
│   │   ├── process-refund.ts
│   │   └── validate-order.ts
│   └── order_workflow.asl.json
├── infra/
│   └── main.tf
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

`ValidateOrder` invokes our external TypeScript handler in `src/handlers/validate-order.ts`, which shares its error names, status constants, and validation rule with `src/domain/order-contract.ts`:

```ts
export async function handler(event: ValidateOrderEvent): Promise<ValidateOrderResult> {
  assertValidOrderEvent(event);
  return { valid: true, orderId: event.orderId };
}
```

Two downstream states (`AuthorizePayment` and `ReserveInventory`) pause via `.waitForTaskToken` for test-driven payment/inventory workers. On `InventoryUnavailable`, `RefundPayment` sends an SQS task token to our **real SQS Event Source Mapping Lambda** in `src/handlers/process-refund.ts`. That worker parses each SQS batch record, writes `refundId` and `refundedAmount` to DynamoDB (`attribute_exists(orderId)`), calls `SendTaskSuccess` back to Step Functions, and returns `batchItemFailures` for any poisoned message:

```ts
export async function handler(event: SqsEvent): Promise<SqsBatchResponse> {
  const tableName = process.env["ORDERS_TABLE_NAME"];
  if (!tableName) {
    throw new Error("Missing ORDERS_TABLE_NAME environment variable");
  }

  const batchItemFailures: SqsBatchItemFailure[] = [];

  for (const record of event.Records) {
    try {
      const payload = parseRefundQueueMessage(record.body);
      const refundId = `refund-${payload.orderId}`;

      await dynamoDb.send(
        new UpdateItemCommand({
          TableName: tableName,
          Key: { orderId: { S: payload.orderId } },
          UpdateExpression: "SET refundId = :refundId, refundedAmount = :amount",
          ConditionExpression: "attribute_exists(orderId)",
          ExpressionAttributeValues: {
            ":refundId": { S: refundId },
            ":amount": { N: String(payload.amount) },
          },
        }),
      );

      await stepFunctions.send(
        new SendTaskSuccessCommand({
          taskToken: payload.taskToken,
          output: JSON.stringify({ refunded: true, refundId }),
        }),
      );
    } catch (error) {
      console.error("Refund worker failed record", { messageId: record.messageId, error: String(error) });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}
```

## Step 1: Compile ASL to XState and prove safety + weak-fair termination

In `tests/helpers/model-checker.ts`, `buildMachineFromAsl()` reads `src/order_workflow.asl.json`, creates XState v5 transitions from every `Next` and `Catch` rule in the real workflow, and binds `TASK_ORACLE` (the business guards and context effects per step using `ORDER_STATUS`, `WORKFLOW_ERROR`, and `isValidOrderAmount()` from `src/domain/order-contract.ts`).

If someone deletes a `Catch` edge in `order_workflow.asl.json` or routes `ReserveInventory` past `RefundPayment`, `@xstate/graph` catches it directly on the real ASL topology before Docker even runs a container. Then `exploreAllPaths()` runs `getAdjacencyMap` and `getSimplePaths` across the 4 input combinations (`orderExists` in `{false, true}` and `amount` in `{0, 100}`), and `assertWeakFairTermination(adj)` checks five safety invariants:

- `NoConfirmedWithoutValidationPaymentAndInventory`
- `RefundedOnInventoryFailure`
- `NoRefundWhenPaymentNotAuthorized`
- `InvalidAmountNeverWritesDynamoDB`
- `DuplicateDoesNotOverwriteLedger`

```ts
{
  name: "RefundedOnInventoryFailure",
  check: (pc, ctx) =>
    pc !== "FailInventory" ||
    (ctx.ledger === ORDER_STATUS.REFUNDED &&
      ctx.paymentAuthorized &&
      !ctx.inventoryReserved &&
      ctx.refundSent &&
      ctx.failureError === WORKFLOW_ERROR.INVENTORY_UNAVAILABLE),
}
```

It then builds reverse edges from `adjacencyMapToArray(adj)` and runs a backward BFS from every `status === "done"` (`type: "final"`) node. That proves two things at once: no non-terminal state has zero outgoing transitions (deadlock freedom), and every reachable state has a fair path to termination (`<>Terminal`, temporal liveness under weak fairness). In `0.08ms`, `exploreAllPaths()` visits `19` distinct states and returns all **6** reachable terminal paths:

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
2. If the emulator is not running, builds `aws-emulator:latest` for your CPU architecture, and mounts `~/.aws/emulator` into the container, starts it on `127.0.0.1:9297` with `--telemetry off`, and waits for `/__admin/health`. On startup, the container writes its self-signed `ca.pem` and `emulator_credentials` into that mounted folder.
3. Reads `emulator_credentials` and `ca.pem`, and configures `IAMClient`, `LambdaClient`, `DynamoDBClient`, `SQSClient`, and `SFNClient` with `disableHostPrefix: true`.

The `disableHostPrefix: true` flag stops AWS SDK v3 from prepending prefixes to `127.0.0.1` on Step Functions operations like `StartSyncExecution` (which would otherwise look up `sync-127.0.0.1` and fail to resolve).

Next, `provisionOrderWorkflow()` in `tests/helpers/emulator.ts` stops writing imperative AWS SDK setup calls and instead deploys real infrastructure via **Terraform** (`infra/main.tf`):

1. Bundles `src/handlers/validate-order.ts` and `src/handlers/process-refund.ts` with `Bun.build` (`target: "node"`, `external: ["@aws-sdk/*"]`) and writes `.cache/dist/*.zip`.
2. Points `terraform init` and `terraform apply` directly at AWS Emulator using `AWS_ENDPOINT_URL`, `AWS_CA_BUNDLE`, `AWS_SHARED_CREDENTIALS_FILE`, and `AWS_EC2_METADATA_DISABLED=true`.
3. Lets `infra/main.tf` create the DynamoDB table, three SQS queues, scoped IAM roles and policies, both `nodejs22.x` Lambdas, the SQS Event Source Mapping (`ReportBatchItemFailures`), and the Step Functions state machine (`templatefile("../src/order_workflow.asl.json", ...)`).
4. Reads `terraform output -json` and waits for the Event Source Mapping to reach `Enabled`.

```hcl
resource "aws_sfn_state_machine" "order_workflow" {
  name     = "order-workflow-${var.name_prefix}"
  role_arn = aws_iam_role.sfn_order.arn
  type     = "STANDARD"

  definition = templatefile("${path.module}/../src/order_workflow.asl.json", {
    VALIDATE_ORDER_FN_ARN = aws_lambda_function.validate_order.arn
    ORDERS_TABLE_NAME     = aws_dynamodb_table.orders.name
    PAYMENT_QUEUE_URL     = aws_sqs_queue.payment.url
    INVENTORY_QUEUE_URL   = aws_sqs_queue.inventory.url
    REFUND_QUEUE_URL      = aws_sqs_queue.refund.url
  })

  depends_on = [aws_iam_role_policy.sfn_order]
}
```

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

`verifyExecutionTrace()` replays every `StateEntered` event from `GetExecutionHistory` through XState's `initialTransition()` and `transition()` functions (rejecting self-loops with `Object.is(next, snapshot)`), checking invariants at every step and requiring a `done` terminal state. Additional checks prove `verifyExecutionTrace()` rejects illegal transitions and incomplete traces, and invoke `process-refund` with malformed SQS records to verify `batchItemFailures`.

Finally, `buildCoverageAttestation()` checks that **100% of the 14 ASL states** and **100% of the 6 model paths** were executed and verified, writing `.cache/verification-attestation.json` with a SHA-256 digest of `src/order_workflow.asl.json`.

## Run everything in one command

With Docker running, Terraform (`>= 1.6`), and Bun installed (and no Java, AWS account, or manual environment setup):

```bash
bun run verify
```

This runs `bun install`, `tsc --noEmit`, proves invariants and weak-fair termination across all 19 reachable XState states, executes all 6 paths on AWS Emulator, verifies every `GetExecutionHistory` trace, and prints the attestation:

```plaintext
$ bun install && bun run typecheck && bun test --timeout 120000
bun install v1.4.5 (a7733435c)

Checked 42 installs across 43 packages (no changes) [5.00ms]
$ tsc --noEmit
bun test v1.4.5 (a7733435c)

tests/order-workflow.test.ts:
✓ Exhaustive Step Functions verification on AWS Emulator > Step 1: Model checker proves invariants and weak-fair termination [0.01ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=0_pay=NONE_inv=NONE [572.56ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=DECLINE_inv=NONE [582.87ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=SUCCEED_inv=SUCCEED [587.77ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=false_amt=100_pay=SUCCEED_inv=UNAVAILABLE [575.93ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=true_amt=0_pay=NONE_inv=NONE [550.75ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 2: Run path exists=true_amt=100_pay=NONE_inv=NONE [569.49ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 3: Rejects illegal trace skipping RefundPayment [1.16ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 3: Rejects incomplete non-terminal trace [0.43ms]
✓ Exhaustive Step Functions verification on AWS Emulator > Step 3: Refund SQS worker reports partial batch failures without crashing valid handlers [10.99ms]

=== Verification Attestation ===
{
  "generatedAt": "2026-12-09T07:14:03.092Z",
  "aslSha256": "57bfb2f8666037b4e0939c94bd1e4e6d3a463862aca66397c4ff29f09a152a60",
  "modelCheck": {
    "distinctStates": 19,
    "invariantsChecked": [
      "NoConfirmedWithoutValidationPaymentAndInventory",
      "RefundedOnInventoryFailure",
      "NoRefundWhenPaymentNotAuthorized",
      "InvalidAmountNeverWritesDynamoDB",
      "DuplicateDoesNotOverwriteLedger"
    ],
    "livenessChecked": [
      "WeakFairTermination"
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
✓ Exhaustive Step Functions verification on AWS Emulator > Step 4: Attests 100% ASL state and path coverage [0.88ms]

 11 pass
 0 fail
 51 expect() calls
Ran 11 tests across 1 file. [15.46s]
```

## The sharp edges

**Mark `@aws-sdk/*` external when bundling `nodejs22.x` Lambdas for AWS Emulator:** Bundling `@aws-sdk/client-dynamodb` directly into your handler zip caused `TypeError: object is not extensible` inside AWS Emulator's Lambda runtime. Passing `external: ["@aws-sdk/*"]` to `Bun.build` uses the built-in `NODE_PATH` SDKs inside `/opt/nodejs/node22/node_modules`, and AWS Emulator routes `DynamoDBClient` and `SFNClient` back to the emulator automatically.

**Wait for SQS Event Source Mapping `Enabled` before starting executions:** `CreateEventSourceMapping` returns in state `Creating`. Polling `GetEventSourceMappingCommand` until `State === "Enabled"` prevents `.waitForTaskToken` SQS callbacks from waiting in the queue before the Lambda poller starts.

**Wait for DynamoDB `ACTIVE` and Lambda `Active` after creation:** AWS Emulator starts new DynamoDB tables in `CREATING` and new Lambda functions in `Pending`. Immediate calls fail with `ResourceNotFoundException` or `ResourceConflictException` until you call `waitUntilTableExists(...)` and `waitUntilFunctionActiveV2(...)` (also note AWS Emulator runs Python and Node.js Lambda runtimes, not custom `provided.al2023` runtimes).

**Everything lives in memory:** Stopping the AWS Emulator container wipes IAM roles, Lambda functions, DynamoDB tables, SQS queues, and Step Functions executions, and rotates `ca.pem` and `emulator_credentials` on the next start. That works well for isolated CI runs, not for persistent state.

**Keep `127.0.0.1` as the emulator host:** The emulator binds to `127.0.0.1:9297` and signs `ca.pem` for that address. Switching to `localhost` also trips virtual-host rewrites in AWS SDK v3 if you add S3 later.

**Check `aws/aws-emulator` `issues/things-that-do-not-work/` before adding complex ASL features:** As of November 2026, `Credentials.RoleArn` on a Task, Activity tasks inside `Map`/`Parallel`, and `Catch` on `States.Timeout` have documented gaps in AWS Emulator.

**Set `ResultPath` explicitly on Lambda, DynamoDB, and SQS tasks:** Omitting `ResultPath` replaces the state input payload (`$`) with the task response and drops `$.orderId` and `$.amount` for downstream states.

**Reset stale local Terraform state when the emulator restarts:** Because AWS Emulator stores every resource only in memory, restarting the container wipes deployed tables, queues, functions, and roles. Checking `DescribeStateMachine` before `terraform apply` (and deleting stale `.cache/terraform/terraform.tfstate` when unreachable) keeps Terraform runs idempotent while still doing real drift detection on a warm emulator.

**Do not treat AWS Emulator as an IAM security test:** `infra/main.tf` attaches scoped IAM roles for API parity, but AWS documents that AWS Emulator should not be used to test security boundaries. Test least-privilege IAM policies against real AWS.

## Trade-offs

**Positives**

- Single command (`bun run verify`) runs XState v5 + `@xstate/graph` model checking, weak-fair termination (`<>Terminal`), AWS Emulator execution, trace verification, and coverage attestation with zero JVM tooling.
- `tests/` stays small and readable as four building blocks (`model-checker.ts`, `emulator.ts`, `step-functions.ts`, `order-workflow.test.ts`).
- 100% of the 14 ASL states and 100% of the 6 reachable paths are exercised and attested against the `src/order_workflow.asl.json` SHA-256 hash.

**Negatives**

- `@xstate/graph` + `assertWeakFairTermination()` proves weak-fair termination and safety on finite workflows, though it does not replace TLA+ symmetry reduction or strong-fairness properties across unbounded concurrent multi-actor systems.
- Adding a new non-terminal state to `src/order_workflow.asl.json` requires adding a matching task contract in `TASK_ORACLE` inside `tests/helpers/model-checker.ts` (`buildMachineFromAsl()` throws immediately if one is missing).
- `tests/helpers/step-functions.ts` assumes sequential runs per provisioned workflow so SQS `ReceiveMessage` polling does not hide another execution's callbacks.

## What I tested, and what I did not

I tested a single 14-state `STANDARD` Step Functions workflow invoking an external `nodejs22.x` TypeScript Lambda (`arn:aws:states:::lambda:invoke`), DynamoDB conditional writes (`PutItem` and `UpdateItem`), SQS `.waitForTaskToken` callbacks, exhaustive XState v5 + `@xstate/graph` model checking with weak-fair termination across `19` distinct states, and trace verification using Bun 1.4.5, Docker, and AWS Emulator on macOS arm64.

I did not test `EXPRESS` workflows, `Map` or `Parallel` states, `provided.al2023` Lambda runtimes, least-privilege IAM enforcement on real AWS, or concurrent executions racing on the same `orderId`.

## Wrapping up

You do not need a sandbox AWS account, static mock files, or a separate JVM model checker to get both invariant checks and weak-fair termination for finite Step Functions workflows.

Combining **XState v5**, **`@xstate/graph`**, and a short weak-fairness graph runner keeps every test helper readable, runs all reachable paths against real emulated Lambda, DynamoDB, SQS, and Step Functions services, and outputs a verifiable 100% coverage attestation in one command.

If you try this setup with AWS Emulator and Bun in CI, let me know in the comments what worked and which Step Functions edges you hit.

To clone and run everything in one step:

```bash
git clone https://github.com/oieduardorabelo/aws-emulator-stepfunctions-xstate-testing.git
cd aws-emulator-stepfunctions-xstate-testing
bun run verify
```
