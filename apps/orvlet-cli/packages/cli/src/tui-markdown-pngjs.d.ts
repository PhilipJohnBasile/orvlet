// Public pngjs 7 sync decoder (MIT). Validate encoded dimensions before this allocating boundary.
declare module "pngjs" {
  export const PNG: {
    sync: {
      read(bytes: Uint8Array, options?: { skipRescale?: boolean; checkCRC?: boolean }): {
        width: number; height: number; data: Uint8Array;
      };
      write(image: { width: number; height: number; data: Uint8Array }, options?: { colorType?: 2 | 6 }): Uint8Array;
    };
  };
}
