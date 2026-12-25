export function useRemoteConnectionEntryVisibility(): boolean {
  // The SSH entry is duplicated before the internal-only gate; the external network environment will be hidden along with it.
  // but SSH availability depends on the target machine, the network link and credentials, not on "whether the current client is online".
  // Remote connection is a general SSH capability and should not be disabled by the internal network policy of products that have been retired.
  return true;
}
