import { Ajv2020 } from "ajv/dist/2020.js";
import { remoteConnectionsSchema } from "./remote-connections-schema.generated.js";
import type {
  RemoteConnectionAddRequest, RemoteConnectionRequest, RemoteConnectionTarget,
  RemoteConnectionsResponse, RemoteConnectionTestResponse,
} from "./remote-connections.generated.js";

export type * from "./remote-connections.generated.js";

const ajv = new Ajv2020({ strict: false, coerceTypes: false });
const validator = <T>(name: string) => ajv.compile<T>({ $defs: remoteConnectionsSchema.$defs, $ref: `#/$defs/${name}` });
export const isRemoteConnectionAddRequest = validator<RemoteConnectionAddRequest>("RemoteConnectionAddRequest");
export const isRemoteConnectionRequest = validator<RemoteConnectionRequest>("RemoteConnectionRequest");
export const isRemoteConnectionTarget = validator<RemoteConnectionTarget>("RemoteConnectionTarget");
export const isRemoteConnectionsResponse = validator<RemoteConnectionsResponse>("RemoteConnectionsResponse");
export const isRemoteConnectionTestResponse = validator<RemoteConnectionTestResponse>("RemoteConnectionTestResponse");
