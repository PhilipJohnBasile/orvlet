// Vite `?worker&url`: the URL of a separately bundled worker script.
declare module "*?worker&url" {
  const src: string;
  export default src;
}
declare module "maplibre-gl/dist/maplibre-gl-worker.mjs";
