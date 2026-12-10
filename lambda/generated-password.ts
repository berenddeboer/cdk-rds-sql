import { createHash, randomBytes } from "node:crypto"
import {
  DeleteParameterCommand,
  GetParameterCommand,
  ListTagsForResourceCommand,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm"
import { backOff } from "exponential-backoff"
import { GENERATED_PASSWORD_OWNER_TAG } from "../src/enum"
import type { CustomResourceResponse, GeneratedPasswordProperties } from "./types"

const ssm = new SSMClient({
  requestHandler: { connectionTimeout: 5000, requestTimeout: 10000 },
})

function hasErrorName(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name
}

// IAM permissions and concurrent writes can take a moment to settle. Never
// propagate raw SDK errors from password operations.
function retrySsm<T>(send: () => Promise<T>): Promise<T> {
  return backOff(send, {
    numOfAttempts: 6,
    startingDelay: 500,
    maxDelay: 4000,
    retry: (error: unknown) =>
      hasErrorName(error, "AccessDeniedException") || hasErrorName(error, "TooManyUpdates"),
  })
}

async function checkOwner(name: string, owner: string): Promise<"owned" | "missing" | "other"> {
  try {
    const { TagList } = await retrySsm(() =>
      ssm.send(new ListTagsForResourceCommand({ ResourceType: "Parameter", ResourceId: name }))
    )
    return TagList?.some((tag) => tag.Key === GENERATED_PASSWORD_OWNER_TAG && tag.Value === owner)
      ? "owned"
      : "other"
  } catch (error) {
    // ListTagsForResource reports a nonexistent parameter as InvalidResourceId.
    if (hasErrorName(error, "InvalidResourceId")) return "missing"
    throw new Error(`Cannot check ownership of SSM password parameter ${name}`)
  }
}

export async function readGeneratedPassword(name: string): Promise<string> {
  const command = new GetParameterCommand({ Name: name, WithDecryption: true })
  const { Parameter } = await retrySsm(() => ssm.send(command)).catch((error: unknown) => {
    if (hasErrorName(error, "ParameterNotFound")) {
      throw new Error(`Expected SSM password parameter ${name} is missing`)
    }
    throw new Error(`Cannot read SSM password parameter ${name} with decryption`)
  })
  if (Parameter?.Type !== "SecureString" || !Parameter.Value) {
    throw new Error(`Expected SSM password parameter ${name} to be a nonempty SecureString`)
  }
  return Parameter.Value
}

export async function manageGeneratedPassword(
  event: {
    RequestType: "Create" | "Update" | "Delete"
    StackId: string
    LogicalResourceId: string
    PhysicalResourceId?: string
  },
  props: GeneratedPasswordProperties
): Promise<CustomResourceResponse> {
  const name = props.ParameterName
  const owner = createHash("sha256")
    .update(`${event.StackId}\n${event.LogicalResourceId}`)
    .digest("hex")
  const response = { PhysicalResourceId: event.PhysicalResourceId ?? name }

  switch (event.RequestType) {
    case "Create": {
      // Tag the parameter in the same write so a retry can recover even when
      // the first write succeeded but its response was lost.
      const command = new PutParameterCommand({
        Name: name,
        Value: `Aa1!${randomBytes(24).toString("base64url")}`,
        Type: "SecureString",
        Tier: "Standard",
        Overwrite: false,
        Tags: [{ Key: GENERATED_PASSWORD_OWNER_TAG, Value: owner }],
      })
      try {
        await retrySsm(() => ssm.send(command))
      } catch (error) {
        if (!hasErrorName(error, "ParameterAlreadyExists")) {
          throw new Error(`Cannot create SSM password parameter ${name}`)
        }
        if ((await checkOwner(name, owner)) !== "owned") {
          throw new Error(
            `SSM password parameter ${name} already exists and is not owned by this resource`
          )
        }
      }
      break
    }
    case "Update": {
      if (name !== event.PhysicalResourceId) {
        throw new Error("Cannot change parameterPrefix for an existing SSM password")
      }
      const ownership = await checkOwner(name, owner)
      if (ownership === "missing") {
        throw new Error(`Expected SSM password parameter ${name} is missing`)
      }
      if (ownership !== "owned") {
        throw new Error(`SSM password parameter ${name} is not owned by this resource`)
      }
      break
    }
    case "Delete":
      if ((await checkOwner(name, owner)) === "owned") {
        try {
          await retrySsm(() => ssm.send(new DeleteParameterCommand({ Name: name })))
        } catch (error) {
          if (!hasErrorName(error, "ParameterNotFound")) {
            throw new Error(`Cannot delete SSM password parameter ${name}`)
          }
        }
      }
      break
  }
  return response
}
