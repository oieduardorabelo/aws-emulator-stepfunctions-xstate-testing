# AWS Emulator + AWS Step Functions Formal Verification with TLA+

Verify a 14-state AWS Step Functions order saga against **[AWS Emulator](https://github.com/aws/aws-emulator)** (invoking a TypeScript Lambda, DynamoDB, and SQS without an AWS account), exhaustively explore every reachable path with **TLA+ / TLC**, validate every `GetExecutionHistory` trace back against the TLA+ spec, and emit a **100% state and path coverage attestation** in one command.

See [`POST.md`](POST.md) for the full walkthrough.

![Architecture overview of AWS Emulator Step Functions formal verification with TLA+ and Bun](assets/architecture-overview.png)

## What gets verified

1. **Formal model check (`spec/OrderWorkflow.tla`):** TLC explores all reachable states (`25` generated, `19` distinct) and checks 6 safety invariants plus liveness (`EventuallyTerminates`).
2. **Exhaustive AWS Emulator execution (`6/6` TLC paths):** Every reachable terminal path runs live on AWS Emulator (`ValidateOrder` TypeScript Lambda -> `RecordOrder` DynamoDB -> `AuthorizePayment` / `ReserveInventory` SQS callbacks -> `RefundPayment` compensation).
3. **Formal trace validation (`spec/TraceValidator.tla`):** Every `GetExecutionHistory` trace from AWS Emulator is checked back through TLC.
4. **Coverage attestation (`.cache/verification-attestation.json`):** Asserts `100%` ASL state coverage (`14/14` states) and `100%` TLC path coverage (`6/6` paths) with SHA-256 digests of the spec and ASL.

## Layout

`src/` holds your Step Functions workflow and Lambda handler, `spec/` holds your TLA+ specification, and `tests/` holds the AWS Emulator + TLC verification harness.

```plaintext
.
├── src/
│   ├── handlers/
│   │   └── validate-order.ts       # External TypeScript Lambda handler
│   └── order_workflow.asl.json     # Single 14-state Step Functions ASL definition
├── spec/
│   ├── OrderWorkflow.tla           # TLA+ model with safety invariants & liveness
│   ├── OrderWorkflow.cfg           # TLC model-checking config
│   └── TraceValidator.tla          # Validates GetExecutionHistory traces via TLC
├── tests/
│   ├── helpers/
│   │   ├── emulator.ts             # Starts AWS Emulator, bundles Lambda & provisions AWS resources
│   │   ├── runner.ts               # Drives TLC scenarios & SQS callbacks on AWS Emulator
│   │   └── tlc.ts                  # Runs TLC model checks, trace validation & coverage attestation
│   └── order-workflow.test.ts      # Exhaustive TLC + AWS Emulator suite
├── docker/
│   └── Dockerfile                  # Builds AWS Emulator from AWS's AL2023 RPM
├── assets/
│   ├── architecture-overview.png   # End-to-end TLA+ + AWS Emulator verification flow
│   └── order-saga-workflow.png     # 14-state Order Saga diagram
├── POST.md
├── README.md
├── package.json
└── tsconfig.json
```

## Run everything

Prerequisites: **Bun** and **Docker** (running). Local Java is optional (`tests/helpers/tlc.ts` falls back to `eclipse-temurin:21-jre-alpine` in Docker).

```bash
bun run verify
```
