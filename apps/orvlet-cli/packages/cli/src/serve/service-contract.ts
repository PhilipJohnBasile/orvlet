export interface ServiceCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  version: string;
  stopSignal?: AbortSignal;
}
