/** Shows the image-input badge exactly when the model's configured capabilities say it accepts images. */
export function shouldShowModelVisionBadge(supportsImage: boolean | null | undefined): boolean {
  return supportsImage === true;
}
