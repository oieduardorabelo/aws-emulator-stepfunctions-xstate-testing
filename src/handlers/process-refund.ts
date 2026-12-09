import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { SFNClient, SendTaskSuccessCommand } from "@aws-sdk/client-sfn";
import {
  parseRefundQueueMessage,
  type SqsBatchItemFailure,
  type SqsBatchResponse,
  type SqsEvent,
} from "../domain/order-contract.ts";

const dynamoDb = new DynamoDBClient({});
const stepFunctions = new SFNClient({});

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
