declare module "*.css";
declare module "*.mp3";
declare module "*.wav";
declare module "*.png";
declare module "*.svg";
declare module "*.webp";

// Vite `?url` resource imports (such as the pdf.js worker); returns the resource URL string after bundling.
declare module "*?url" {
  const src: string;
  export default src;
}
