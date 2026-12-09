# AWS Emulator + AWS Step Functions Verification with TypeScript and Bun

Verify a single 14-state AWS Step Functions order saga locally against **[AWS Emulator](https://github.com/aws/aws-emulator)** (invoking a TypeScript Lambda, DynamoDB, and SQS without an AWS account) using **XState v5 + `@xstate/graph`** as the model checker, weak-fair termination liveness prover, trace verifier, and **100% state and path coverage attestation** in one command.

See [`POST.md`](POST.md) for the full walkthrough.

![Architecture overview of AWS Emulator Step Functions verification with TypeScript and Bun](assets/architecture-overview.png)

## How the 4 building blocks work

1. **Compile ASL to XState and prove liveness (`tests/helpers/model-checker.ts`):** Compiles `src/order_workflow.asl.json` directly into an XState v5 machine (`StartAt`, `Next`, `Catch`), attaches domain task contracts (`TASK_ORACLE`) from `src/domain/order-contract.ts`, uses `@xstate/graph` (`getAdjacencyMap` + `getSimplePaths`) across `19` distinct reachable states, checks 5 safety invariants + weak-fair termination (`<>Terminal`), and extracts all `6` terminal paths.
2. **Provision with Terraform & drive AWS Emulator (`infra/main.tf`, `tests/helpers/emulator.ts`, `tests/helpers/step-functions.ts`):** Starts `aws-emulator` in Docker, bundles `src/handlers/validate-order.ts` and `src/handlers/process-refund.ts`, deploys the real `infra/main.tf` Terraform stack directly into AWS Emulator (`DynamoDB`, `SQS`, `IAM`, `Lambda`, SQS `EventSourceMapping`, and `Step Functions`), and runs every path end-to-end.
3. **Replay `GetExecutionHistory` (`tests/helpers/model-checker.ts`):** Feeds the real Step Functions `StateEntered` events into XState's pure `transition()` function, asserting legal state transitions, safety invariants, and terminal completion.
4. **Emit coverage attestation (`.cache/verification-attestation.json`):** Asserts `100%` ASL state coverage (`14/14` states) and `100%` path coverage (`6/6` paths) with weak-fair termination and a SHA-256 digest of `src/order_workflow.asl.json`.

## Layout

`src/` holds your Step Functions workflow, shared domain contract, and Lambda handler, while `tests/` holds the readable verification building blocks.

```plaintext
.
├── src/
│   ├── domain/
│   │   └── order-contract.ts       # Order statuses, workflow errors & validation contract
│   ├── handlers/
│   │   ├── process-refund.ts       # SQS ESM Lambda worker (DynamoDB update + SendTaskSuccess)
│   │   └── validate-order.ts       # External TypeScript Lambda handler
│   └── order_workflow.asl.json     # Single 14-state Step Functions ASL definition
├── infra/
│   └── main.tf                     # Terraform stack deploying DynamoDB, SQS, IAM, Lambdas & Step Functions
├── tests/
│   ├── helpers/
│   │   ├── model-checker.ts        # Compiles ASL -> XState v5, @xstate/graph prover & trace verifier
│   │   ├── emulator.ts             # Starts AWS Emulator, bundles Lambda zips & runs Terraform apply
│   │   └── step-functions.ts       # Focused Step Functions & SQS callback building blocks
│   └── order-workflow.test.ts      # 4-step exhaustive test suite
├── docker/
│   └── Dockerfile                  # Builds AWS Emulator from AWS's AL2023 RPM
├── assets/
│   ├── architecture-overview.png   # End-to-end TypeScript + AWS Emulator verification flow
│   └── order-saga-workflow.png     # 14-state Order Saga diagram
├── POST.md
├── README.md
├── package.json
└── tsconfig.json
```

## Run everything

Prerequisites: **Bun**, **Docker** (running), and **Terraform** (`>= 1.6`). No Java, AWS account, or manual environment setup is required.

```bash
bun run verify
```
