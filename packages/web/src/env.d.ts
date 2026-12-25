declare module "*.css";
declare module "@orvlet/ui/styles.css";

interface ImportMetaEnv {
  // Hand-written Vite env shape; built-in values the entry reads must be declared here to pass typecheck.
  readonly BASE_URL: string;
  readonly DEV: boolean;
  readonly PROD: boolean;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
