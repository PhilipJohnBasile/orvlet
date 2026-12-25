/** A formal Model Connectivity test results. */
export type ModelConnectivityResult =
  | { readonly success: true }
  | {
      readonly success: false;
      readonly error: {
        readonly message: string;
        /** Configuration of connection test boundaries confirmed qualifications fail; other execution errors retain the original message. */
        readonly code?: "provider-unavailable" | "model-unavailable";
      };
    };
