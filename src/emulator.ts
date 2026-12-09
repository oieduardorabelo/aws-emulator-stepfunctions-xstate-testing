import { existsSync, mkdirSync, readFileSync } from "node:fs";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CreateTableCommand, DynamoDBClient, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { CreateRoleCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import { CreateStateMachineCommand, SFNClient } from "@aws-sdk/client-sfn";
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import { NodeHttpHandler } from "@smithy/node-http-handler";

const ROOT_DIR = resolve(import.meta.dir, "..");
const DOCKER_DIR = join(ROOT_DIR, "docker");
const ASL_PATH = join(ROOT_DIR, "workflows", "order_workflow.asl.json");

const PORT = Number.parseInt(process.env["AWS_EMULATOR_PORT"] ?? "9297", 10);
const ENDPOINT = `https://127.0.0.1:${PORT}`;
const EMULATOR_ROOT = join(homedir(), ".aws", "emulator");
const EMULATOR_STATE_DIR = join(EMULATOR_ROOT, String(PORT));
const CA_PATH = join(EMULATOR_STATE_DIR, "ca.pem");
const CREDS_PATH = join(EMULATOR_STATE_DIR, "emulator_credentials");
const IMAGE_NAME = "aws-emulator:latest";
const CONTAINER_NAME = `aws-emulator-${PORT}`;

export interface EmulatorClients {
  readonly endpoint: string;
  readonly iam: IAMClient;
  readonly dynamodb: DynamoDBClient;
  readonly sqs: SQSClient;
  readonly sfn: SFNClient;
}

export interface ProvisionedWorkflow {
  readonly tableName: string;
  readonly paymentQueueUrl: string;
  readonly inventoryQueueUrl: string;
  readonly refundQueueUrl: string;
  readonly stateMachineArn: string;
}

async function isEmulatorHealthy(): Promise<boolean> {
  if (!existsSync(CA_PATH) || !existsSync(CREDS_PATH)) {
    return false;
  }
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
    const stderr = new TextDecoder().decode(proc.stderr);
    throw new Error(`docker ${args.join(" ")} failed:\n${stderr}`);
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

export async function ensureEmulatorRunning(): Promise<void> {
  if (await isEmulatorHealthy()) {
    return;
  }

  runDocker(["info"]);

  const imageCheck = Bun.spawnSync(["docker", "image", "inspect", IMAGE_NAME], {
    stdout: "ignore",
    stderr: "ignore",
  });
  if (imageCheck.exitCode !== 0) {
    const rpmArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    runDocker(["build", "--build-arg", `RPM_ARCH=${rpmArch}`, "-t", IMAGE_NAME, DOCKER_DIR]);
  }

  mkdirSync(EMULATOR_ROOT, { recursive: true });
  const existingId = runDocker(["ps", "-aq", "-f", `name=^/${CONTAINER_NAME}$`]);
  if (existingId) {
    runDocker(["rm", "-f", CONTAINER_NAME]);
  }

  const home = homedir();
  const linuxUidArgs =
    process.platform === "linux" && process.getuid && process.getgid
      ? ["--user", `${process.getuid()}:${process.getgid()}`]
      : [];

  runDocker([
    "run",
    "-d",
    "--rm",
    "--name",
    CONTAINER_NAME,
    ...linuxUidArgs,
    "--memory=2g",
    "--memory-swap=2g",
    "-p",
    `127.0.0.1:${PORT}:${PORT}`,
    "-e",
    `HOME=${home}`,
    "-v",
    `${EMULATOR_ROOT}:${EMULATOR_ROOT}`,
    IMAGE_NAME,
    "-p",
    String(PORT),
    "--telemetry",
    process.env["EMULATOR_TELEMETRY"] ?? "off",
  ]);

  for (let i = 0; i < 30; i++) {
    if (await isEmulatorHealthy()) {
      return;
    }
    await Bun.sleep(1000);
  }

  const logsProc = Bun.spawnSync(["docker", "logs", CONTAINER_NAME], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const logs =
    new TextDecoder().decode(logsProc.stdout) + new TextDecoder().decode(logsProc.stderr);
  throw new Error(`Timed out waiting for AWS Emulator at ${ENDPOINT}/__admin/health\n${logs}`);
}

function readCredentials(): {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
} {
  const text = readFileSync(CREDS_PATH, "utf-8");
  const accessKeyId = /^\s*aws_access_key_id\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const secretAccessKey = /^\s*aws_secret_access_key\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();
  const sessionToken = /^\s*aws_session_token\s*=\s*(.+)\s*$/m.exec(text)?.[1]?.trim();

  if (!accessKeyId || !secretAccessKey) {
    throw new Error(`Invalid AWS Emulator credentials in ${CREDS_PATH}`);
  }
  return {
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
  };
}

export async function createEmulatorClients(): Promise<EmulatorClients> {
  await ensureEmulatorRunning();

  const ca = readFileSync(CA_PATH, "utf-8");
  const config = {
    endpoint: ENDPOINT,
    region: process.env["AWS_REGION"] ?? "us-east-1",
    credentials: readCredentials(),
    requestHandler: new NodeHttpHandler({ httpsAgent: new https.Agent({ ca }) }),
    // Required by AWS Emulator so SDK calls like StartSyncExecution do not prepend host prefixes.
    disableHostPrefix: true,
  };

  return {
    endpoint: ENDPOINT,
    iam: new IAMClient(config),
    dynamodb: new DynamoDBClient(config),
    sqs: new SQSClient(config),
    sfn: new SFNClient(config),
  };
}

export async function provisionOrderWorkflow(
  clients: EmulatorClients,
  runId = crypto.randomUUID().slice(0, 8),
): Promise<ProvisionedWorkflow> {
  const tableName = `orders-${runId}`;
  const roleName = `sfn-order-role-${runId}`;

  const tableResp = await clients.dynamodb.send(
    new CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: "orderId", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "orderId", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    }),
  );
  await waitUntilTableExists({ client: clients.dynamodb, maxWaitTime: 30 }, { TableName: tableName });
  const tableArn = tableResp.TableDescription?.TableArn;
  if (!tableArn) {
    throw new Error("DynamoDB CreateTable returned no TableArn");
  }

  const [paymentQ, inventoryQ, refundQ] = await Promise.all([
    clients.sqs.send(new CreateQueueCommand({ QueueName: `payment-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `inventory-${runId}` })),
    clients.sqs.send(new CreateQueueCommand({ QueueName: `refund-${runId}` })),
  ]);

  if (!paymentQ.QueueUrl || !inventoryQ.QueueUrl || !refundQ.QueueUrl) {
    throw new Error("SQS CreateQueue returned an empty QueueUrl");
  }

  const queueArns = await Promise.all(
    [paymentQ.QueueUrl, inventoryQ.QueueUrl, refundQ.QueueUrl].map(async (queueUrl) => {
      const attrs = await clients.sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["QueueArn"] }),
      );
      const arn = attrs.Attributes?.["QueueArn"];
      if (!arn) {
        throw new Error(`SQS GetQueueAttributes returned no QueueArn for ${queueUrl}`);
      }
      return arn;
    }),
  );

  const roleResp = await clients.iam.send(
    new CreateRoleCommand({
      RoleName: roleName,
      AssumeRolePolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: { Service: "states.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ],
      }),
    }),
  );

  const roleArn = roleResp.Role?.Arn;
  if (!roleArn) {
    throw new Error("IAM CreateRole returned no Role.Arn");
  }

  await clients.iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: "OrderWorkflowPermissions",
      PolicyDocument: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Action: ["dynamodb:PutItem", "dynamodb:UpdateItem"],
            Resource: tableArn,
          },
          {
            Effect: "Allow",
            Action: ["sqs:SendMessage"],
            Resource: queueArns,
          },
        ],
      }),
    }),
  );

  const definition = readFileSync(ASL_PATH, "utf-8")
    .replaceAll("${ORDERS_TABLE_NAME}", tableName)
    .replaceAll("${PAYMENT_QUEUE_URL}", paymentQ.QueueUrl)
    .replaceAll("${INVENTORY_QUEUE_URL}", inventoryQ.QueueUrl)
    .replaceAll("${REFUND_QUEUE_URL}", refundQ.QueueUrl);

  const smResp = await clients.sfn.send(
    new CreateStateMachineCommand({
      name: `order-workflow-${runId}`,
      definition,
      roleArn,
      type: "STANDARD",
    }),
  );

  if (!smResp.stateMachineArn) {
    throw new Error("SFN CreateStateMachine returned no stateMachineArn");
  }

  return {
    tableName,
    paymentQueueUrl: paymentQ.QueueUrl,
    inventoryQueueUrl: inventoryQ.QueueUrl,
    refundQueueUrl: refundQ.QueueUrl,
    stateMachineArn: smResp.stateMachineArn,
  };
}
