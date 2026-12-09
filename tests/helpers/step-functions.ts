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
import { WORKFLOW_ERROR } from "../../src/domain/order-contract.ts";
import type { EmulatorClients, ProvisionedWorkflow } from "./emulator.ts";
import type { ScenarioPath } from "./model-checker.ts";

export async function seedExistingOrder(
  clients: EmulatorClients,
  tableName: string,
  orderId: string,
): Promise<void> {
  await clients.dynamodb.send(
    new PutItemCommand({
      TableName: tableName,
      Item: { orderId: { S: orderId }, status: { S: "EXISTING" }, amount: { N: "50" } },
    }),
  );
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

export async function driveExecutionToCompletion(input: {
  readonly clients: EmulatorClients;
  readonly workflow: ProvisionedWorkflow;
  readonly orderId: string;
  readonly scenario: ScenarioPath;
}): Promise<{ readonly executionArn: string; readonly status: string; readonly error: string | undefined }> {
  const { clients, workflow, orderId, scenario } = input;

  const start = await clients.sfn.send(
    new StartExecutionCommand({
      stateMachineArn: workflow.stateMachineArn,
      name: `run-${crypto.randomUUID().slice(0, 12)}`,
      input: JSON.stringify({ orderId, amount: scenario.amount }),
    }),
  );
  const executionArn = start.executionArn!;

  const deadline = Date.now() + 15_000;
  let paymentReplied = false;
  let inventoryReplied = false;

  while (Date.now() < deadline) {
    if (scenario.paymentOutcome && !paymentReplied) {
      paymentReplied = await replyCallback(
        clients,
        workflow.paymentQueueUrl,
        orderId,
        scenario.paymentOutcome === "DECLINE" ? WORKFLOW_ERROR.PAYMENT_DECLINED : null,
        { authorized: true },
      );
    }
    if (scenario.inventoryOutcome && !inventoryReplied) {
      inventoryReplied = await replyCallback(
        clients,
        workflow.inventoryQueueUrl,
        orderId,
        scenario.inventoryOutcome === "UNAVAILABLE" ? WORKFLOW_ERROR.INVENTORY_UNAVAILABLE : null,
        { reserved: true },
      );
    }

    const desc = await clients.sfn.send(new DescribeExecutionCommand({ executionArn }));
    if (desc.status && desc.status !== "RUNNING") {
      return { executionArn, status: desc.status, error: desc.error };
    }
    await Bun.sleep(50);
  }

  throw new Error(`Execution ${executionArn} did not finish within 15s`);
}

export async function readEnteredStates(
  clients: EmulatorClients,
  executionArn: string,
): Promise<readonly string[]> {
  const events: HistoryEvent[] = [];
  let nextToken: string | undefined;
  do {
    const page = await clients.sfn.send(
      new GetExecutionHistoryCommand({
        executionArn,
        includeExecutionData: true,
        ...(nextToken ? { nextToken } : {}),
      }),
    );
    events.push(...(page.events ?? []));
    nextToken = page.nextToken;
  } while (nextToken);

  return events
    .filter((e) => (e.type ?? "").endsWith("StateEntered"))
    .map((e) => e.stateEnteredEventDetails?.name ?? "");
}

export async function readOrderSideEffects(
  clients: EmulatorClients,
  workflow: ProvisionedWorkflow,
  orderId: string,
): Promise<{ readonly ledger: string | undefined; readonly refundCount: number }> {
  const item = await clients.dynamodb.send(
    new GetItemCommand({ TableName: workflow.tableName, Key: { orderId: { S: orderId } } }),
  );
  const refundMsgs = await clients.sqs.send(
    new ReceiveMessageCommand({ QueueUrl: workflow.refundQueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 0 }),
  );
  const matching = (refundMsgs.Messages ?? []).filter(
    (m) => m.Body && (JSON.parse(m.Body) as { orderId?: string }).orderId === orderId,
  );
  for (const m of matching) {
    if (m.ReceiptHandle) {
      await clients.sqs.send(
        new DeleteMessageCommand({ QueueUrl: workflow.refundQueueUrl, ReceiptHandle: m.ReceiptHandle }),
      );
    }
  }
  return { ledger: item.Item?.["status"]?.S, refundCount: matching.length };
}
