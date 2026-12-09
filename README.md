# AWS Emulator + AWS Step Functions Testing with XState and Bun

Test an AWS Step Functions order saga locally against **[AWS Emulator](https://github.com/aws/aws-emulator)** (a Dockerized, in-memory AWS API emulator from AWS requiring no AWS account) across 4 scenarios, and verify each `GetExecutionHistory` trace against an **XState v5** specification in one command.

See [`POST.md`](POST.md) for the full walkthrough.

![Architecture overview of AWS Emulator Step Functions testing with XState and Bun](assets/architecture-overview.png)

## Scenarios tested

1. **Happy path (`CONFIRMED`):** Payment and inventory callbacks succeed, DynamoDB reaches `CONFIRMED` with 0 refunds.
2. **Payment declined (`FAILED`):** Payment callback fails with `PaymentDeclined`, execution stops before inventory with 0 refunds and marks DynamoDB `FAILED`.
3. **Inventory unavailable (`REFUNDED`):** Payment succeeds, inventory fails with `InventoryUnavailable`, emits 1 SQS refund message and marks DynamoDB `REFUNDED`.
4. **Duplicate order (`EXISTING`):** Pre-seeded `orderId` hits DynamoDB's `attribute_not_exists(orderId)` condition check, execution fails with `DuplicateOrder` without overwriting the row.

## Layout

`src/` holds your Step Functions workflow and XState specification, while `tests/` holds the AWS Emulator test harness and runner.

```plaintext
.
├── src/
│   ├── handlers/
│   │   └── validate-order.ts       # External TypeScript Lambda handler
│   ├── order_workflow.asl.json     # 12-state Step Functions ASL definition
│   ├── validate_order_workflow.asl.json # Step Functions ASL invoking validate-order Lambda
│   └── order-machine.ts            # XState v5 specification & safety invariants
├── tests/
│   ├── helpers/
│   │   ├── emulator.ts             # Starts AWS Emulator, bundles Lambda & provisions AWS resources
│   │   ├── runner.ts               # Step Functions + SQS callback runner
│   │   └── trace-verifier.ts       # Extracts GetExecutionHistory & replays XState
│   └── order-workflow.test.ts      # 4 saga scenarios + 3 XState tests + 2 Lambda invoke tests
├── docker/
│   └── Dockerfile                  # Builds AWS Emulator from AWS's AL2023 RPM
├── assets/
│   ├── architecture-overview.png   # Test flow between Bun, AWS Emulator, and XState
│   └── order-saga-workflow.png     # 12-state Order Saga diagram
├── POST.md
├── README.md
├── package.json
└── tsconfig.json
```

## Run everything

Prerequisites: **Bun** and **Docker** (running). No AWS account or environment setup is required.

```bash
bun run verify
```

What `bun run verify` does:

1. Installs npm dependencies (`bun install`).
2. Runs strict TypeScript checks (`tsc --noEmit`).
3. Runs `bun test`, whose `beforeAll` hook builds and starts `aws-emulator:latest` on `127.0.0.1:9297` if it is not already healthy, provisions a DynamoDB table (waiting for `ACTIVE`), SQS queues, a `nodejs22.x` Lambda bundled from TypeScript (waiting for `Active`), scoped IAM roles, and the Step Functions state machines, then runs all 9 tests.

*(Note: The first run downloads the Amazon Linux 2023 RPM to build `aws-emulator:latest` and leaves the container running on `127.0.0.1:9297` so repeat runs finish in seconds.)*
