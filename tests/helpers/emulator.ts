import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { IAMClient } from "@aws-sdk/client-iam";
import { LambdaClient, ListEventSourceMappingsCommand } from "@aws-sdk/client-lambda";
import { DescribeStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { SQSClient } from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { zipSync } from "fflate";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const DOCKER_DIR = join(ROOT_DIR, "docker");
const INFRA_DIR = join(ROOT_DIR, "infra");
const DIST_DIR = join(ROOT_DIR, ".cache", "dist");
const TF_STATE_DIR = join(ROOT_DIR, ".cache", "terraform");
const TF_STATE_PATH = join(TF_STATE_DIR, "terraform.tfstate");
const VALIDATE_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "validate-order.ts");
const REFUND_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "process-refund.ts");

const PORT = Number.parseInt(process.env["AWS_EMULATOR_PORT"] ?? "9297", 10);
const ENDPOINT = `https://127.0.0.1:${PORT}`;
const EMULATOR_ROOT = join(homedir(), ".aws", "emulator");
const CA_PATH = join(EMULATOR_ROOT, String(PORT), "ca.pem");
const CREDS_PATH = join(EMULATOR_ROOT, String(PORT), "emulator_credentials");
const IMAGE_NAME = "aws-emulator:latest";
const CONTAINER_NAME = `aws-emulator-${PORT}`;

export interface EmulatorClients {
  readonly iam: IAMClient;
  readonly dynamodb: DynamoDBClient;
  readonly sqs: SQSClient;
  readonly sfn: SFNClient;
  readonly lambda: LambdaClient;
}

export interface ProvisionedWorkflow {
  readonly tableName: string;
  readonly paymentQueueUrl: string;
  readonly inventoryQueueUrl: string;
  readonly refundQueueUrl: string;
  readonly processRefundFnName: string;
  readonly stateMachineArn: string;
}

async function isEmulatorHealthy(): Promise<boolean> {
  if (!existsSync(CA_PATH) || !existsSync(CREDS_PATH)) return false;
  const ca = readFileSync(CA_PATH, "utf-8");
  return new Promise((res) => {
    const req = https.get(`${ENDPOINT}/__admin/health`, { ca, timeout: 1500 }, (resp) => {
      resp.resume();
      res(resp.statusCode === 200);
    });
    req.on("error", () => res(false));
    req.on("timeout", () => {
      req.destroy();
      res(false);
    });
  });
}

function runDocker(args: readonly string[]): string {
  const proc = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`docker ${args[0]} failed:\n${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export async function ensureEmulatorRunning(): Promise<void> {
  if (await isEmulatorHealthy()) return;

  runDocker(["info"]);
  const hasImage = Bun.spawnSync(["docker", "image", "inspect", IMAGE_NAME], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0;
  if (!hasImage) {
    const rpmArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    runDocker(["build", "--build-arg", `RPM_ARCH=${rpmArch}`, "-t", IMAGE_NAME, DOCKER_DIR]);
  }

  mkdirSync(EMULATOR_ROOT, { recursive: true });
  if (runDocker(["ps", "-aq", "-f", `name=^/${CONTAINER_NAME}$`])) {
    runDocker(["rm", "-f", CONTAINER_NAME]);
  }

  const uidArgs =
    process.platform === "linux" && process.getuid && process.getgid
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : [];

  runDocker([
    "run", "-d", "--rm", "--name", CONTAINER_NAME, ...uidArgs,
    "--memory=2g", "--memory-swap=2g", "-p", `127.0.0.1:${PORT}:${PORT}`,
    "-e", `HOME=${homedir()}`, "-v", `${EMULATOR_ROOT}:${EMULATOR_ROOT}`,
    IMAGE_NAME, "-p", String(PORT), "--telemetry", process.env["EMULATOR_TELEMETRY"] ?? "off",
  ]);

  for (let i = 0; i < 30; i++) {
    if (await isEmulatorHealthy()) return;
    await Bun.sleep(1000);
  }
  throw new Error(`Timed out waiting for AWS Emulator at ${ENDPOINT}/__admin/health`);
}

function readCredentials() {
  const text = readFileSync(CREDS_PATH, "utf-8");
  const accessKeyId = /^\s*aws_access_key_id\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const secretAccessKey = /^\s*aws_secret_access_key\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const sessionToken = /^\s*aws_session_token\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Invalid credentials in ${CREDS_PATH}`);
  }
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

export async function createEmulatorClients(): Promise<EmulatorClients> {
  await ensureEmulatorRunning();
  const config = {
    endpoint: ENDPOINT,
    region: process.env["AWS_REGION"] ?? "us-east-1",
    credentials: readCredentials(),
    requestHandler: new NodeHttpHandler({
      httpsAgent: new https.Agent({ ca: readFileSync(CA_PATH, "utf-8") }),
    }),
    disableHostPrefix: true,
  };
  return {
    iam: new IAMClient(config),
    dynamodb: new DynamoDBClient(config),
    sqs: new SQSClient(config),
    sfn: new SFNClient(config),
    lambda: new LambdaClient(config),
  };
}

function resolveTerraformBin(): string {
  const fromPath = Bun.which("terraform");
  if (fromPath) return fromPath;
  const miseShim = join(homedir(), ".local", "share", "mise", "shims", "terraform");
  if (existsSync(miseShim)) return miseShim;
  throw new Error("terraform CLI not found on PATH or ~/.local/share/mise/shims/terraform");
}

function runTerraform(args: readonly string[]): string {
  const tfBin = resolveTerraformBin();
  const proc = Bun.spawnSync([tfBin, `-chdir=${INFRA_DIR}`, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      AWS_ENDPOINT_URL: ENDPOINT,
      AWS_REGION: process.env["AWS_REGION"] ?? "us-east-1",
      AWS_CA_BUNDLE: CA_PATH,
      AWS_SHARED_CREDENTIALS_FILE: CREDS_PATH,
      AWS_EC2_METADATA_DISABLED: "true",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`terraform ${args[0]} failed:\n${new TextDecoder().decode(proc.stderr)}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

async function bundleLambdaZipToDisk(entrypoint: string, outPath: string): Promise<void> {
  const bundle = await Bun.build({
    entrypoints: [entrypoint],
    target: "node",
    format: "esm",
    external: ["@aws-sdk/*"],
  });
  const jsBytes = new TextEncoder().encode(await bundle.outputs[0]!.text());
  writeFileSync(outPath, zipSync({ "index.mjs": jsBytes }));
}

async function waitForFunctionEventSourceEnabled(lambda: LambdaClient, functionName: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const resp = await lambda.send(new ListEventSourceMappingsCommand({ FunctionName: functionName }));
    const mapping = resp.EventSourceMappings?.[0];
    if (mapping?.State === "Enabled") return;
    await Bun.sleep(400);
  }
  throw new Error(`Timed out waiting for event source mapping on "${functionName}" to become Enabled`);
}

function readTerraformOutputs(): ProvisionedWorkflow {
  const raw = runTerraform(["output", "-json", `-state=${TF_STATE_PATH}`]);
  const parsed = JSON.parse(raw) as Record<string, { value: string }>;
  return {
    tableName: parsed["table_name"]!.value,
    paymentQueueUrl: parsed["payment_queue_url"]!.value,
    inventoryQueueUrl: parsed["inventory_queue_url"]!.value,
    refundQueueUrl: parsed["refund_queue_url"]!.value,
    processRefundFnName: parsed["process_refund_fn_name"]!.value,
    stateMachineArn: parsed["state_machine_arn"]!.value,
  };
}

async function hasLiveState(clients: EmulatorClients): Promise<boolean> {
  if (!existsSync(TF_STATE_PATH)) return false;
  try {
    const existing = readTerraformOutputs();
    await clients.sfn.send(new DescribeStateMachineCommand({ stateMachineArn: existing.stateMachineArn }));
    return true;
  } catch {
    return false;
  }
}

export async function provisionOrderWorkflow(clients: EmulatorClients): Promise<ProvisionedWorkflow> {
  mkdirSync(DIST_DIR, { recursive: true });
  mkdirSync(TF_STATE_DIR, { recursive: true });

  await Promise.all([
    bundleLambdaZipToDisk(VALIDATE_HANDLER_PATH, join(DIST_DIR, "validate-order.zip")),
    bundleLambdaZipToDisk(REFUND_HANDLER_PATH, join(DIST_DIR, "process-refund.zip")),
  ]);

  if (!existsSync(join(INFRA_DIR, ".terraform"))) {
    runTerraform(["init", "-input=false"]);
  }

  // AWS Emulator is in-memory; reset stale Terraform state if the container restarted.
  const prefixPath = join(TF_STATE_DIR, "name-prefix.txt");
  let namePrefix: string;
  if (await hasLiveState(clients) && existsSync(prefixPath)) {
    namePrefix = readFileSync(prefixPath, "utf-8").trim();
  } else {
    rmSync(TF_STATE_PATH, { force: true });
    rmSync(`${TF_STATE_PATH}.backup`, { force: true });
    namePrefix = crypto.randomUUID().slice(0, 8);
    writeFileSync(prefixPath, `${namePrefix}\n`, "utf-8");
  }

  runTerraform([
    "apply",
    "-auto-approve",
    "-input=false",
    `-state=${TF_STATE_PATH}`,
    `-var=name_prefix=${namePrefix}`,
  ]);

  const workflow = readTerraformOutputs();
  await waitForFunctionEventSourceEnabled(clients.lambda, workflow.processRefundFnName);
  return workflow;
}
