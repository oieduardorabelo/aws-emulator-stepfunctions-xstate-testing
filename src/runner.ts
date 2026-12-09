import { GetItemCommand, PutItemCommand } from "@aws-sdk/client-dynamodb";
import {
  DescribeExecutionCommand,
  GetExecutionHistoryCommand,
  type HistoryEvent,
  SendTaskFailureCommand,
  SendTaskSuccessCommand,
  StartExecutionCommand,
} from "@aws-sdk/client-sfn";
import { DeleteMessageCommand, ReceiveMessageCommand } from "@aws-sdk/client-sqs";
import type { EmulatorClients, ProvisionedWorkflow } from "./emulator.ts";
import {
  type WorkflowState,
  extractStatesFromHistory,
  verifyTraceWithXState,
} from "./order-machine.ts";

export interface RunOrderInput {
  readonly clients: EmulatorClients;
  readonly workflow: ProvisionedWorkflow;
  readonly orderExists?: boolean;
  readonly paymentOutcome?: "SUCCEED" | "DECLINE";
  readonly inventoryOutcome?: "SUCCEED" | "UNAVAILABLE";
}

export interface RunOrderResult {
  readonly status: string;
  readonly error: string | undefined;
  readonly states: readonly WorkflowState[];
  readonly actualLedger: string | undefined;
  readonly refundCount: number;
}

async function replyCallback(
  clients: EmulatorClients,
  queueUrl: string,
  orderId: string,
  failError: string | null,
  successOutput: Record<string, unknown>,
): Promise<boolean> {
  const resp = await clients.sqs.send(
    new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 5, WaitTimeSeconds: 0 }),
  );

  for (const msg of resp.Messages ?? []) {
    if (!msg.Body || !msg.ReceiptHandle) continue;
    const body = JSON.parse(msg.Body) as { orderId: string; taskToken: string };
    if (body.orderId !== orderId) continue;

    if (failError !== null) {
      await clients.sfn.send(
        new SendTaskFailureCommand({
          taskToken: body.taskToken,
          error: failError,
          cause: `Simulated ${failError}`,
        }),
      );
    } else {
      await clients.sfn.send(
        new SendTaskSuccessCommand({
          taskToken: body.taskToken,
          output: JSON.stringify(successOutput),
        }),
      );
    }

    await clients.sqs.send(
      new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: msg.ReceiptHandle }),
    );
    return true;
  }

  return false;
}

export async function runOrderWorkflow(input: RunOrderInput): Promise<RunOrderResult> {
  const { clients, workflow } = input;
  const orderExists = input.orderExists ?? false;
  const orderId = `ord-${crypto.randomUUID().slice(0, 10)}`;

  // 1. Pre-seed DynamoDB when testing duplicate-order idempotency.
  if (orderExists) {
    await clients.dynamodb.send(
      new PutItemCommand({
        TableName: workflow.tableName,
        Item: {
          orderId: { S: orderId },
          status: { S: "EXISTING" },
          amount: { N: "50" },
        },
      }),
    );
  }

  // 2. Start the Step Functions execution in AWS Emulator.
  const start = await clients.sfn.send(
    new StartExecutionCommand({
      stateMachineArn: workflow.stateMachineArn,
      name: `run-${crypto.randomUUID().slice(0, 12)}`,
      input: JSON.stringify({ orderId, amount: 100 }),
    }),
  );
  if (!start.executionArn) {
    throw new Error("StartExecution returned no executionArn");
  }

  // 3. Drive .waitForTaskToken callbacks over SQS until execution reaches a terminal status.
  const deadline = Date.now() + 15_000;
  let status = "RUNNING";
  let error: string | undefined;
  let paymentReplied = false;
  let inventoryReplied = false;

  while (Date.now() < deadline) {
    if (input.paymentOutcome && !paymentReplied) {
      paymentReplied = await replyCallback(
        clients,
        workflow.paymentQueueUrl,
        orderId,
        input.paymentOutcome === "DECLINE" ? "PaymentDeclined" : null,
        { authorized: true },
      );
    }
    if (input.inventoryOutcome && !inventoryReplied) {
      inventoryReplied = await replyCallback(
        clients,
        workflow.inventoryQueueUrl,
        orderId,
        input.inventoryOutcome === "UNAVAILABLE" ? "InventoryUnavailable" : null,
        { reserved: true },
      );
    }

    const desc = await clients.sfn.send(
      new DescribeExecutionCommand({ executionArn: start.executionArn }),
    );
    status = desc.status ?? "RUNNING";
    error = desc.error;
    if (status === "SUCCEEDED" || status === "FAILED" || status === "TIMED_OUT" || status === "ABORTED") {
      break;
    }
    await Bun.sleep(50);
  }

  if (status === "RUNNING") {
    throw new Error(`Execution ${start.executionArn} did not finish within 15s`);
  }

  // 4. Paginate GetExecutionHistory and verify the trace against XState & invariants.
  const events: HistoryEvent[] = [];
  let nextToken: string | undefined;
  do {
    const history = await clients.sfn.send(
      new GetExecutionHistoryCommand({
        executionArn: start.executionArn,
        includeExecutionData: true,
        ...(nextToken ? { nextToken } : {}),
      }),
    );
    events.push(...(history.events ?? []));
    nextToken = history.nextToken;
  } while (nextToken);

  const states = extractStatesFromHistory(events);
  const expectedCtx = verifyTraceWithXState({ states, orderExists });

  if (expectedCtx.failureError !== (error ?? "NONE")) {
    throw new Error(
      `Execution error "${error ?? "NONE"}" did not match XState model "${expectedCtx.failureError}"`,
    );
  }

  // 5. Read the final DynamoDB order row and SQS refund queue.
  const itemResp = await clients.dynamodb.send(
    new GetItemCommand({ TableName: workflow.tableName, Key: { orderId: { S: orderId } } }),
  );
  const refundResp = await clients.sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: workflow.refundQueueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 0,
    }),
  );
  const refunds = (refundResp.Messages ?? []).filter(
    (m) => m.Body && (JSON.parse(m.Body) as { orderId?: string }).orderId === orderId,
  );
  for (const m of refunds) {
    if (m.ReceiptHandle) {
      await clients.sqs.send(
        new DeleteMessageCommand({ QueueUrl: workflow.refundQueueUrl, ReceiptHandle: m.ReceiptHandle }),
      );
    }
  }

  return {
    status,
    error,
    states,
    actualLedger: itemResp.Item?.["status"]?.S,
    refundCount: refunds.length,
  };
}
