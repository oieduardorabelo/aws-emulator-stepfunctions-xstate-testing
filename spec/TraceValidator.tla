---- MODULE TraceValidator ----
EXTENDS OrderWorkflow, TLC

CONSTANTS
    ExpectedTrace,
    InputOrderExists,
    InputAmount

VARIABLE idx

TraceInit ==
    /\ Init
    /\ orderExists = InputOrderExists
    /\ amount = InputAmount
    /\ idx = 1
    /\ pc = ExpectedTrace[1]

TraceNext ==
    /\ idx < Len(ExpectedTrace)
    /\ Next
    /\ pc' = ExpectedTrace[idx + 1]
    /\ idx' = idx + 1

TraceDone ==
    /\ idx = Len(ExpectedTrace)
    /\ pc \in TerminalStates
    /\ UNCHANGED <<vars, idx>>

TraceSpec ==
    TraceInit /\ [][TraceNext \/ TraceDone]_<<vars, idx>> /\ WF_<<vars, idx>>(TraceNext)

TraceMatched ==
    <>(idx = Len(ExpectedTrace) /\ pc \in TerminalStates)

====
