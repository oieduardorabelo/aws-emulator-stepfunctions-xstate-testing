# AWS Emulator + AWS Step Functions Verification with TypeScript and Bun

Verify a single 14-state AWS Step Functions order saga locally against **[AWS Emulator](https://github.com/aws/aws-emulator)** (invoking a TypeScript Lambda, DynamoDB, and SQS without an AWS account) using a pure TypeScript BFS model checker, trace verifier, and **100% state and path coverage attestation** in one command.

See [`POST.md`](POST.md) for the full walkthrough.

![Architecture overview of AWS Emulator Step Functions verification with TypeScript and Bun](assets/architecture-overview.png)

## How the 4 building blocks work

1. **Explore every state (`tests/helpers/model-checker.ts`):** A pure TypeScript breadth-first search explores all `19` distinct reachable states, checks 5 safety invariants, and extracts all `6` terminal paths.
2. **Drive AWS Emulator (`tests/helpers/emulator.ts`, `tests/helpers/step-functions.ts`):** Starts `aws-emulator` in Docker, bundles `src/handlers/validate-order.ts` into a `nodejs22.x` Lambda, provisions DynamoDB and SQS, and runs every path end-to-end.
3. **Verify `GetExecutionHistory` (`tests/helpers/model-checker.ts`):** Replays the real Step Functions `StateEntered` events back through the model rules and checks every invariant.
4. **Emit coverage attestation (`.cache/verification-attestation.json`):** Asserts `100%` ASL state coverage (`14/14` states) and `100%` path coverage (`6/6` paths) with a SHA-256 digest of `src/order_workflow.asl.json`.

## Layout

`src/` holds your Step Functions workflow and Lambda handler, while `tests/` holds the readable verification building blocks.

```plaintext
.
├── src/
│   ├── handlers/
│   │   └── validate-order.ts       # External TypeScript Lambda handler
│   └── order_workflow.asl.json     # Single 14-state Step Functions ASL definition
├── tests/
│   ├── helpers/
│   │   ├── model-checker.ts        # Pure TypeScript BFS prover, trace verifier & attestation
│   │   ├── emulator.ts             # Starts AWS Emulator, bundles Lambda & provisions AWS resources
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

Prerequisites: **Bun** and **Docker** (running). No Java, AWS account, or environment setup is required.

```bash
bun run verify
```
