/**
 * The ui package is typechecked separately, and side-effect CSS imports in component source are also directly involved in the analysis.
 * Previously only web/desktop declared *.css, causing TS2882 when ui imported third-party styles in this project.
 * Declare ui's own types here so that type checking stays consistent with how the bundler actually processes them.
 */
declare module "*.css";
