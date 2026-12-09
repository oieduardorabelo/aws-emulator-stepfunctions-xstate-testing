import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HistoryEvent } from "@aws-sdk/client-sfn";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const SPEC_DIR = join(ROOT_DIR, "spec");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const CACHE_DIR = join(ROOT_DIR, ".cache");
const TLA_JAR = join(CACHE_DIR, "tla2tools.jar");
const STATES_DOT = join(CACHE_DIR, "states.dot");
const ATTESTATION_PATH = join(CACHE_DIR, "verification-attestation.json");
const TLA_URL = "https://github.com/tlaplus/tlaplus/releases/latest/download/tla2tools.jar";
const JRE_IMAGE = process.env["TLC_DOCKER_IMAGE"] ?? "eclipse-temurin:21-jre-alpine";

export interface TlaScenario {
  readonly name: string;
  readonly orderExists: boolean;
  readonly amount: number;
  readonly paymentOutcome: "SUCCEED" | "DECLINE" | null;
  readonly inventoryOutcome: "SUCCEED" | "UNAVAILABLE" | null;
  readonly expectedStates: readonly string[];
  readonly expectedTerminalStatus: "SUCCEEDED" | "FAILED";
  readonly expectedLedger: string;
  readonly expectedError: string;
  readonly expectedRefundSent: boolean;
}

export interface TlcModelCheckResult {
  readonly statesGenerated: number;
  readonly distinctStates: number;
  readonly scenarios: readonly TlaScenario[];
}

export interface VerificationAttestation {
  readonly generatedAt: string;
  readonly specSha256: string;
  readonly aslSha256: string;
  readonly tlcModelCheck: {
    readonly statesGenerated: number;
    readonly distinctStates: number;
    readonly invariantsChecked: readonly string[];
    readonly livenessChecked: readonly string[];
    readonly passed: boolean;
  };
  readonly coverage: {
    readonly totalAslStates: number;
    readonly coveredAslStates: readonly string[];
    readonly stateCoveragePercent: number;
    readonly totalTlcPaths: number;
    readonly executedPaths: number;
    readonly pathCoveragePercent: number;
  };
  readonly traceValidationsPassed: number;
}

async function ensureTlaToolsJar(): Promise<string> {
  mkdirSync(CACHE_DIR, { recursive: true });
  if (existsSync(TLA_JAR)) {
    return TLA_JAR;
  }

  const resp = await fetch(TLA_URL);
  if (!resp.ok) {
    throw new Error(`Failed to download tla2tools.jar: HTTP ${resp.status}`);
  }
  await Bun.write(TLA_JAR, await resp.arrayBuffer());
  return TLA_JAR;
}

function hasLocalJava(): boolean {
  const proc = Bun.spawnSync(["java", "-version"], { stdout: "ignore", stderr: "ignore" });
  return proc.exitCode === 0;
}

function runTlcCommand(workDir: string, tlcArgs: readonly string[]): { exitCode: number; stdout: string; stderr: string } {
  const realWorkDir = realpathSync(workDir);
  if (hasLocalJava()) {
    const proc = Bun.spawnSync(["java", "-XX:+UseParallelGC", "-cp", TLA_JAR, "tlc2.TLC", ...tlcArgs], {
      cwd: realWorkDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: new TextDecoder().decode(proc.stdout),
      stderr: new TextDecoder().decode(proc.stderr),
    };
  }

  const realRootDir = realpathSync(ROOT_DIR);
  const mounts = [
    "-v",
    `${realRootDir}:${realRootDir}`,
    ...(realWorkDir.startsWith(realRootDir) ? [] : ["-v", `${realWorkDir}:${realWorkDir}`]),
  ];

  const proc = Bun.spawnSync(
    [
      "docker",
      "run",
      "--rm",
      ...mounts,
      "-w",
      realWorkDir,
      JRE_IMAGE,
      "java",
      "-XX:+UseParallelGC",
      "-cp",
      TLA_JAR,
      "tlc2.TLC",
      ...tlcArgs,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

interface RawDotNode {
  readonly id: string;
  readonly pc: string;
  readonly orderExists: boolean;
  readonly amount: number;
  readonly ledger: string;
  readonly refundSent: boolean;
  readonly failureError: string;
}

const TERMINAL_STATES = new Set([
  "RejectInvalidOrder",
  "RejectDuplicate",
  "FailPayment",
  "OrderSucceeded",
  "FailInventory",
]);

function parseDotLabel(rawLabel: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const rawLine of rawLabel.replaceAll("\\n", "\n").split("\n")) {
    let line = rawLine.trim();
    if (line.startsWith("/\\\\ ")) line = line.slice(4).trim();
    else if (line.startsWith("/\\ ")) line = line.slice(3).trim();
    const eq = line.indexOf(" = ");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 3).trim().replaceAll('\\"', '"');
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return fields;
}

function parseScenariosFromDot(dotText: string): readonly TlaScenario[] {
  const nodes = new Map<string, RawDotNode>();
  const edges = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  const nodeRe = /^\s*(-?\d+)\s+\[label="((?:[^"\\]|\\.)*)"(?:,[^\]]*)?\];?\s*$/;
  const edgeRe = /^\s*(-?\d+)\s+->\s+(-?\d+)(?:\s*\[[^\]]*\])?;?\s*$/;

  for (const line of dotText.split(/\r?\n/)) {
    const nm = nodeRe.exec(line);
    if (nm) {
      const f = parseDotLabel(nm[2]!);
      const id = nm[1]!;
      nodes.set(id, {
        id,
        pc: f["pc"] ?? "",
        orderExists: f["orderExists"] === "TRUE",
        amount: Number.parseInt(f["amount"] ?? "0", 10),
        ledger: f["ledger"] ?? "NONE",
        refundSent: f["refundSent"] === "TRUE",
        failureError: f["failureError"] ?? "NONE",
      });
      if (!edges.has(id)) edges.set(id, []);
      if (!inDegree.has(id)) inDegree.set(id, 0);
      continue;
    }
    const em = edgeRe.exec(line);
    if (em && em[1] !== em[2]) {
      const list = edges.get(em[1]!) ?? [];
      list.push(em[2]!);
      edges.set(em[1]!, list);
      inDegree.set(em[2]!, (inDegree.get(em[2]!) ?? 0) + 1);
      if (!inDegree.has(em[1]!)) inDegree.set(em[1]!, 0);
    }
  }

  const initNodes = [...nodes.values()].filter(
    (n) => n.pc === "ValidateOrder" && (inDegree.get(n.id) ?? 0) === 0,
  );
  if (initNodes.length === 0) {
    throw new Error("No initial states found in TLC states.dot");
  }

  const scenarios: TlaScenario[] = [];
  const visited = new Set<string>();

  const walk = (node: RawDotNode, path: RawDotNode[]): void => {
    if (TERMINAL_STATES.has(node.pc)) {
      const states = path.map((n) => n.pc);
      const paymentOutcome: "SUCCEED" | "DECLINE" | null = states.includes("MarkPaid")
        ? "SUCCEED"
        : states.includes("MarkPaymentFailed")
          ? "DECLINE"
          : null;
      const inventoryOutcome: "SUCCEED" | "UNAVAILABLE" | null = states.includes("MarkConfirmed")
        ? "SUCCEED"
        : states.includes("RefundPayment")
          ? "UNAVAILABLE"
          : null;

      scenarios.push({
        name: `exists=${node.orderExists}_amt=${node.amount}_pay=${paymentOutcome ?? "NONE"}_inv=${inventoryOutcome ?? "NONE"}`,
        orderExists: node.orderExists,
        amount: node.amount,
        paymentOutcome,
        inventoryOutcome,
        expectedStates: states,
        expectedTerminalStatus: node.pc === "OrderSucceeded" ? "SUCCEEDED" : "FAILED",
        expectedLedger: node.ledger,
        expectedError: node.failureError,
        expectedRefundSent: node.refundSent,
      });
      return;
    }

    for (const nextId of edges.get(node.id) ?? []) {
      if (visited.has(nextId)) continue;
      const next = nodes.get(nextId);
      if (!next) continue;
      visited.add(nextId);
      path.push(next);
      walk(next, path);
      path.pop();
      visited.delete(nextId);
    }
  };

  for (const init of initNodes) {
    visited.add(init.id);
    walk(init, [init]);
    visited.delete(init.id);
  }

  return scenarios.sort((a, b) => a.name.localeCompare(b.name));
}

export async function runTlcModelCheck(): Promise<TlcModelCheckResult> {
  await ensureTlaToolsJar();
  rmSync(STATES_DOT, { force: true });

  const metaDir = join(CACHE_DIR, "tlc-meta");
  mkdirSync(metaDir, { recursive: true });

  const res = runTlcCommand(SPEC_DIR, [
    "-workers",
    "1",
    "-metadir",
    metaDir,
    "-config",
    "OrderWorkflow.cfg",
    "-dump",
    "dot",
    STATES_DOT,
    "OrderWorkflow.tla",
  ]);

  if (res.exitCode !== 0 || !res.stdout.includes("No error has been found")) {
    throw new Error(`TLC model check failed:\n${res.stdout}\n${res.stderr}`);
  }

  const genMatch = /(\d+) states generated, (\d+) distinct states found/.exec(res.stdout);
  const statesGenerated = Number.parseInt(genMatch?.[1] ?? "0", 10);
  const distinctStates = Number.parseInt(genMatch?.[2] ?? "0", 10);
  const scenarios = parseScenariosFromDot(readFileSync(STATES_DOT, "utf-8"));

  return { statesGenerated, distinctStates, scenarios };
}

export function extractStatesFromHistory(events: readonly HistoryEvent[]): readonly string[] {
  const states: string[] = [];
  for (const event of events) {
    if ((event.type ?? "").endsWith("StateEntered")) {
      const name = event.stateEnteredEventDetails?.name;
      if (!name) {
        throw new Error(`Missing state name in StateEntered event: ${JSON.stringify(event)}`);
      }
      states.push(name);
    }
  }
  return states;
}

export async function validateTraceWithTlc(input: {
  readonly states: readonly string[];
  readonly orderExists: boolean;
  readonly amount: number;
}): Promise<void> {
  await ensureTlaToolsJar();
  const workDir = mkdtempSync(join(tmpdir(), "tlc-trace-"));

  try {
    writeFileSync(join(workDir, "OrderWorkflow.tla"), readFileSync(join(SPEC_DIR, "OrderWorkflow.tla"), "utf-8"));
    writeFileSync(join(workDir, "TraceValidator.tla"), readFileSync(join(SPEC_DIR, "TraceValidator.tla"), "utf-8"));

    const tlaSeq = `<< ${input.states.map((s) => `"${s}"`).join(", ")} >>`;
    writeFileSync(
      join(workDir, "TraceSpec.tla"),
      [
        "---- MODULE TraceSpec ----",
        "EXTENDS TraceValidator",
        "",
        `TraceSeq == ${tlaSeq}`,
        `TraceOrderExists == ${input.orderExists ? "TRUE" : "FALSE"}`,
        `TraceAmount == ${input.amount}`,
        "====",
        "",
      ].join("\n"),
    );

    writeFileSync(
      join(workDir, "Trace.cfg"),
      [
        "SPECIFICATION TraceSpec",
        "",
        "CONSTANT",
        "    ValidAmount = 100",
        "    ExpectedTrace <- TraceSeq",
        "    InputOrderExists <- TraceOrderExists",
        "    InputAmount <- TraceAmount",
        "",
        "INVARIANT",
        "    TypeOK",
        "    NoConfirmedWithoutValidationPaymentAndInventory",
        "    RefundedOnInventoryFailure",
        "    NoRefundWhenPaymentNotAuthorized",
        "    InvalidAmountNeverWritesDynamoDB",
        "    DuplicateDoesNotOverwriteLedger",
        "",
        "PROPERTY",
        "    TraceMatched",
        "",
      ].join("\n"),
    );

    const res = runTlcCommand(workDir, [
      "-workers",
      "1",
      "-metadir",
      join(workDir, "meta"),
      "-config",
      "Trace.cfg",
      "TraceSpec.tla",
    ]);

    if (res.exitCode !== 0 || !res.stdout.includes("No error has been found")) {
      throw new Error(`TLC rejected trace ${JSON.stringify(input.states)}:\n${res.stdout}\n${res.stderr}`);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export function getAslStateNames(): readonly string[] {
  const asl = JSON.parse(readFileSync(ASL_PATH, "utf-8")) as { States: Record<string, unknown> };
  return Object.keys(asl.States).sort();
}

export function writeVerificationAttestation(input: {
  readonly modelCheck: TlcModelCheckResult;
  readonly coveredStates: ReadonlySet<string>;
  readonly executedPaths: number;
  readonly traceValidationsPassed: number;
}): VerificationAttestation {
  const aslStates = getAslStateNames();
  const missingStates = aslStates.filter((s) => !input.coveredStates.has(s));
  if (missingStates.length > 0) {
    throw new Error(`Incomplete ASL state coverage! Missing states: ${missingStates.join(", ")}`);
  }
  if (input.executedPaths !== input.modelCheck.scenarios.length) {
    throw new Error(
      `Incomplete TLC path coverage: executed ${input.executedPaths}/${input.modelCheck.scenarios.length}`,
    );
  }

  const sha256 = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");

  const attestation: VerificationAttestation = {
    generatedAt: new Date().toISOString(),
    specSha256: sha256(join(SPEC_DIR, "OrderWorkflow.tla")),
    aslSha256: sha256(ASL_PATH),
    tlcModelCheck: {
      statesGenerated: input.modelCheck.statesGenerated,
      distinctStates: input.modelCheck.distinctStates,
      invariantsChecked: [
        "TypeOK",
        "NoConfirmedWithoutValidationPaymentAndInventory",
        "RefundedOnInventoryFailure",
        "NoRefundWhenPaymentNotAuthorized",
        "InvalidAmountNeverWritesDynamoDB",
        "DuplicateDoesNotOverwriteLedger",
      ],
      livenessChecked: ["EventuallyTerminates"],
      passed: true,
    },
    coverage: {
      totalAslStates: aslStates.length,
      coveredAslStates: [...input.coveredStates].sort(),
      stateCoveragePercent: 100,
      totalTlcPaths: input.modelCheck.scenarios.length,
      executedPaths: input.executedPaths,
      pathCoveragePercent: 100,
    },
    traceValidationsPassed: input.traceValidationsPassed,
  };

  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(ATTESTATION_PATH, `${JSON.stringify(attestation, null, 2)}\n`, "utf-8");
  return attestation;
}
