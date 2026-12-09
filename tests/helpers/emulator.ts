import { existsSync, mkdirSync, readFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CreateTableCommand, DynamoDBClient, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { CreateRoleCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import {
  CreateFunctionCommand,
  LambdaClient,
  waitUntilFunctionActiveV2,
} from "@aws-sdk/client-lambda";
import { CreateStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { zipSync } from "fflate";

const ROOT_DIR = resolve(import.meta.dir, "../..");
const DOCKER_DIR = join(ROOT_DIR, "docker");
const ASL_PATH = join(ROOT_DIR, "src", "order_workflow.asl.json");
const VALIDATE_HANDLER_PATH = join(ROOT_DIR, "src", "handlers", "validate-order.ts");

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

async function createServiceRole(iam: IAMClient, roleName: string, servicePrincipal: string): Promise<string> {
  const resp = await iam.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: servicePrincipal }, Action: "sts:AssumeRole" }],
      }),
    }),
  );
  if (!resp.Role?.Arn) throw new Error(`CreateRole ${roleName} returned no Arn`);
  return resp.Role.Arn;
}

export async function provisionOrderWorkflow(clients: EmulatorClients): Promise<ProvisionedWorkflow> {
  const runId = crypto.randomUUID().slice(0, 8);
  const tableName = `orders-${runId}`;
  const sfnRoleName = `sfn-order-role-${runId}`;
  const fnName = `validate-order-${runId}`;

  const bundle = await Bun.build({ entrypoints: [VALIDATE_HANDLER_PATH], target: "node", format: "esm" });
  const jsBytes = new TextEncoder().encode(await bundle.outputs[0]!.text());
  const zipBytes = zipSync({ "index.mjs": jsBytes });

  const [tableResp, payQ, invQ, refQ, lambdaRoleArn, sfnRoleArn] = await Promise.all([
    clients.dynamodb.send(
      new CreateTableCommand({
        TableName: tableName,
        AttributeDefinitions: [{ AttributeName: "orderId", AttributeType: "S" }],
        KeySchema: [{ AttributeName: "orderId", KeyType: "HASH" }],
        BillingMode: "PAY_PER_REQUEST",
      }),
    ),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `payment-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `inventory-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `refund-${runId}` })),
    createServiceRole(clients.iam, `lambda-validate-role-${runId}`, "lambda.amazonaws.com"),
    createServiceRole(clients.iam, sfnRoleName, "states.amazonaws.com"),
  ]);

  await waitUntilTableExists({ client: clients.dynamodb, maxWaitTime: 30 }, { TableName: tableName });
  const fnResp = await clients.lambda.send(
    new CreateFunctionCommand({
      FunctionName: fnName,
      Runtime: "nodejs22.x",
      Role: lambdaRoleArn,
      Handler: "index.handler",
      Code: { ZipFile: zipBytes },
    }),
  );
  await waitUntilFunctionActiveV2({ client: clients.lambda, maxWaitTime: 30 }, { FunctionName: fnName });

  const queueUrls = [payQ.QueueUrl!, invQ.QueueUrl!, refQ.QueueUrl!];
  const queueArns = await Promise.all(
    queueUrls.map(async (QueueUrl) => {
      const a = await clients.sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ["QueueArn"] }));
      return a.Attributes!["QueueArn"]!;
    }),
  );

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: sfnRoleName,
      PolicyName: "OrderWorkflowPermissions",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: ["lambda:InvokeFunction"], Resource: fnResp.FunctionArn! },
          { Effect: "Allow", Action: ["dynamodb:PutItem", "dynamodb:UpdateItem"], Resource: tableResp.TableDescription!.TableArn! },
          { Effect: "Allow", Action: ["sqs:SendMessage"], Resource: queueArns },
        ],
      }),
    }),
  );

  const definition = readFileSync(ASL_PATH, "utf-8")
    .replaceAll("${VALIDATE_ORDER_FN_ARN}", fnResp.FunctionArn!)
    .replaceAll("${ORDERS_TABLE_NAME}", tableName)
    .replaceAll("${PAYMENT_QUEUE_URL}", payQ.QueueUrl!)
    .replaceAll("${INVENTORY_QUEUE_URL}", invQ.QueueUrl!)
    .replaceAll("${REFUND_QUEUE_URL}", refQ.QueueUrl!);

  const sm = await clients.sfn.send(
    new CreateStateMachineCommand({
      name: `order-workflow-${runId}`,
      definition,
      roleArn: sfnRoleArn,
      type: "STANDARD",
    }),
  );

  return {
    tableName,
    paymentQueueUrl: payQ.QueueUrl!,
    inventoryQueueUrl: invQ.QueueUrl!,
    refundQueueUrl: refQ.QueueUrl!,
    stateMachineArn: sm.stateMachineArn!,
  };
}
