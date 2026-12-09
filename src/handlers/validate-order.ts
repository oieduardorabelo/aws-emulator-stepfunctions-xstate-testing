export interface ValidateOrderEvent {
  readonly orderId: string;
  readonly amount: number;
}

export class InvalidOrderError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InvalidOrderError";
  }
}

export async function handler(
  event: ValidateOrderEvent,
): Promise<{ readonly valid: true; readonly orderId: string }> {
  if (!event.orderId || event.amount <= 0) {
    throw new InvalidOrderError("Order amount must be greater than zero.");
  }

  return { valid: true, orderId: event.orderId };
}
