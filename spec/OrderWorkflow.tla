---- MODULE OrderWorkflow ----
EXTENDS Naturals, Sequences, FiniteSets

CONSTANT ValidAmount

VARIABLES
    pc,
    orderExists,
    amount,
    validated,
    ledger,
    paymentAuthorized,
    inventoryReserved,
    refundSent,
    failureError

vars == <<
    pc,
    orderExists,
    amount,
    validated,
    ledger,
    paymentAuthorized,
    inventoryReserved,
    refundSent,
    failureError
>>

States == {
    "ValidateOrder",
    "RejectInvalidOrder",
    "RecordOrder",
    "RejectDuplicate",
    "AuthorizePayment",
    "MarkPaid",
    "MarkPaymentFailed",
    "FailPayment",
    "ReserveInventory",
    "MarkConfirmed",
    "OrderSucceeded",
    "RefundPayment",
    "MarkRefunded",
    "FailInventory"
}

TerminalStates == {
    "RejectInvalidOrder",
    "RejectDuplicate",
    "FailPayment",
    "OrderSucceeded",
    "FailInventory"
}

LedgerValues == {
    "NONE",
    "EXISTING",
    "PENDING",
    "PAID",
    "CONFIRMED",
    "REFUNDED",
    "FAILED"
}

ErrorValues == {
    "NONE",
    "InvalidOrder",
    "DuplicateOrder",
    "PaymentDeclined",
    "InventoryUnavailable"
}

TypeOK ==
    /\ pc \in States
    /\ orderExists \in BOOLEAN
    /\ amount \in {0, ValidAmount}
    /\ validated \in BOOLEAN
    /\ ledger \in LedgerValues
    /\ paymentAuthorized \in BOOLEAN
    /\ inventoryReserved \in BOOLEAN
    /\ refundSent \in BOOLEAN
    /\ failureError \in ErrorValues

Init ==
    /\ pc = "ValidateOrder"
    /\ orderExists \in BOOLEAN
    /\ amount \in {0, ValidAmount}
    /\ validated = FALSE
    /\ ledger = IF orderExists THEN "EXISTING" ELSE "NONE"
    /\ paymentAuthorized = FALSE
    /\ inventoryReserved = FALSE
    /\ refundSent = FALSE
    /\ failureError = "NONE"

ValidateOrderSuccess ==
    /\ pc = "ValidateOrder"
    /\ amount > 0
    /\ validated' = TRUE
    /\ pc' = "RecordOrder"
    /\ UNCHANGED <<
        orderExists, amount, ledger, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

ValidateOrderInvalid ==
    /\ pc = "ValidateOrder"
    /\ amount <= 0
    /\ pc' = "RejectInvalidOrder"
    /\ failureError' = "InvalidOrder"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        inventoryReserved, refundSent >>

RecordOrderSuccess ==
    /\ pc = "RecordOrder"
    /\ ~orderExists
    /\ ledger' = "PENDING"
    /\ pc' = "AuthorizePayment"
    /\ UNCHANGED <<
        orderExists, amount, validated, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

RecordOrderDuplicate ==
    /\ pc = "RecordOrder"
    /\ orderExists
    /\ pc' = "RejectDuplicate"
    /\ failureError' = "DuplicateOrder"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        inventoryReserved, refundSent >>

AuthorizePaymentSuccess ==
    /\ pc = "AuthorizePayment"
    /\ paymentAuthorized' = TRUE
    /\ pc' = "MarkPaid"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, inventoryReserved,
        refundSent, failureError >>

AuthorizePaymentDeclined ==
    /\ pc = "AuthorizePayment"
    /\ pc' = "MarkPaymentFailed"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

MarkPaidStep ==
    /\ pc = "MarkPaid"
    /\ ledger' = "PAID"
    /\ pc' = "ReserveInventory"
    /\ UNCHANGED <<
        orderExists, amount, validated, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

MarkPaymentFailedStep ==
    /\ pc = "MarkPaymentFailed"
    /\ ledger' = "FAILED"
    /\ pc' = "FailPayment"
    /\ failureError' = "PaymentDeclined"
    /\ UNCHANGED <<
        orderExists, amount, validated, paymentAuthorized,
        inventoryReserved, refundSent >>

ReserveInventorySuccess ==
    /\ pc = "ReserveInventory"
    /\ inventoryReserved' = TRUE
    /\ pc' = "MarkConfirmed"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        refundSent, failureError >>

ReserveInventoryUnavailable ==
    /\ pc = "ReserveInventory"
    /\ pc' = "RefundPayment"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

MarkConfirmedStep ==
    /\ pc = "MarkConfirmed"
    /\ ledger' = "CONFIRMED"
    /\ pc' = "OrderSucceeded"
    /\ UNCHANGED <<
        orderExists, amount, validated, paymentAuthorized,
        inventoryReserved, refundSent, failureError >>

RefundPaymentStep ==
    /\ pc = "RefundPayment"
    /\ refundSent' = TRUE
    /\ pc' = "MarkRefunded"
    /\ UNCHANGED <<
        orderExists, amount, validated, ledger, paymentAuthorized,
        inventoryReserved, failureError >>

MarkRefundedStep ==
    /\ pc = "MarkRefunded"
    /\ ledger' = "REFUNDED"
    /\ pc' = "FailInventory"
    /\ failureError' = "InventoryUnavailable"
    /\ UNCHANGED <<
        orderExists, amount, validated, paymentAuthorized,
        inventoryReserved, refundSent >>

Terminating ==
    /\ pc \in TerminalStates
    /\ UNCHANGED vars

Next ==
    \/ ValidateOrderSuccess
    \/ ValidateOrderInvalid
    \/ RecordOrderSuccess
    \/ RecordOrderDuplicate
    \/ AuthorizePaymentSuccess
    \/ AuthorizePaymentDeclined
    \/ MarkPaidStep
    \/ MarkPaymentFailedStep
    \/ ReserveInventorySuccess
    \/ ReserveInventoryUnavailable
    \/ MarkConfirmedStep
    \/ RefundPaymentStep
    \/ MarkRefundedStep
    \/ Terminating

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

\* Safety invariants
NoConfirmedWithoutValidationPaymentAndInventory ==
    (pc = "OrderSucceeded") =>
        (validated /\ ledger = "CONFIRMED" /\ paymentAuthorized /\ inventoryReserved /\ ~refundSent)

RefundedOnInventoryFailure ==
    (pc = "FailInventory") =>
        (ledger = "REFUNDED" /\ paymentAuthorized /\ ~inventoryReserved /\ refundSent /\ failureError = "InventoryUnavailable")

NoRefundWhenPaymentNotAuthorized ==
    (~paymentAuthorized) => ~refundSent

InvalidAmountNeverWritesDynamoDB ==
    (pc = "RejectInvalidOrder") =>
        (~validated /\ ~paymentAuthorized /\ ~refundSent /\ (orderExists \/ ledger = "NONE"))

DuplicateDoesNotOverwriteLedger ==
    (orderExists) => (ledger = "EXISTING")

\* Liveness property
EventuallyTerminates ==
    <>(pc \in TerminalStates)

====
