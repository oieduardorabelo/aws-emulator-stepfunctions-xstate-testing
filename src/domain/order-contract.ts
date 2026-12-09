export const ORDER_STATUS = {
  PENDING: "PENDING",
  PAID: "PAID",
  CONFIRMED: "CONFIRMED",
  REFUNDED: "REFUNDED",
  FAILED: "FAILED",
} as const;

export type OrderStatus = (typeof ORDER_STATUS)[keyof typeof ORDER_STATUS];
export type OrderLedgerState = OrderStatus | "NONE" | "EXISTING";

export const WORKFLOW_ERROR = {
  INVALID_ORDER: "InvalidOrder",
  INVALID_ORDER_CAUSE: "InvalidOrderError",
  DUPLICATE_ORDER: "DuplicateOrder",
  CONDITIONAL_CHECK_FAILED: "DynamoDB.ConditionalCheckFailedException",
  PAYMENT_DECLINED: "PaymentDeclined",
  INVENTORY_UNAVAILABLE: "InventoryUnavailable",
} as const;

export type WorkflowErrorCode = (typeof WORKFLOW_ERROR)[keyof typeof WORKFLOW_ERROR];
export type WorkflowFailureError =
  | "NONE"
  | typeof WORKFLOW_ERROR.INVALID_ORDER
  | typeof WORKFLOW_ERROR.DUPLICATE_ORDER
  | typeof WORKFLOW_ERROR.PAYMENT_DECLINED
  | typeof WORKFLOW_ERROR.INVENTORY_UNAVAILABLE;

export const ORDER_VALIDATION_RULES = {
  minAmountExclusive: 0,
} as const;

export interface ValidateOrderEvent {
  readonly orderId: string;
  readonly amount: number;
}

export interface ValidateOrderResult {
  readonly valid: true;
  readonly orderId: string;
}

export interface RefundQueueMessage {
  readonly step: "RefundPayment";
  readonly orderId: string;
  readonly amount: number;
  readonly taskToken: string;
}

export interface SqsRecord {
  readonly messageId: string;
  readonly body: string;
}

export interface SqsEvent {
  readonly Records: readonly SqsRecord[];
}

export interface SqsBatchItemFailure {
  readonly itemIdentifier: string;
}

export interface SqsBatchResponse {
  readonly batchItemFailures: readonly SqsBatchItemFailure[];
}

export class InvalidOrderError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = WORKFLOW_ERROR.INVALID_ORDER_CAUSE;
  }
}

export function isValidOrderAmount(amount: number): boolean {
  return Number.isFinite(amount) && amount > ORDER_VALIDATION_RULES.minAmountExclusive;
}

export function assertValidOrderEvent(event: ValidateOrderEvent): void {
  if (!event.orderId || !isValidOrderAmount(event.amount)) {
    throw new InvalidOrderError("Order amount must be greater than zero.");
  }
}

export function parseRefundQueueMessage(rawBody: string): RefundQueueMessage {
  const parsed = JSON.parse(rawBody) as Partial<RefundQueueMessage>;
  if (
    parsed.step !== "RefundPayment" ||
    typeof parsed.orderId !== "string" ||
    parsed.orderId.length === 0 ||
    typeof parsed.amount !== "number" ||
    !isValidOrderAmount(parsed.amount) ||
    typeof parsed.taskToken !== "string" ||
    parsed.taskToken.length === 0
  ) {
    throw new InvalidOrderError("Malformed refund queue message payload.");
  }
  return {
    step: parsed.step,
    orderId: parsed.orderId,
    amount: parsed.amount,
    taskToken: parsed.taskToken,
  };
}
