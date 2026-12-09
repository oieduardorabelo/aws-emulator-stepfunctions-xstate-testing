import {
  assertValidOrderEvent,
  InvalidOrderError,
  type ValidateOrderEvent,
  type ValidateOrderResult,
} from "../domain/order-contract.ts";

export { InvalidOrderError, type ValidateOrderEvent, type ValidateOrderResult };

export async function handler(event: ValidateOrderEvent): Promise<ValidateOrderResult> {
  assertValidOrderEvent(event);
  return { valid: true, orderId: event.orderId };
}
