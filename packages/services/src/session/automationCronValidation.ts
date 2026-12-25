import { Cron } from "croner";

/** validate cron If the statement is legal ( 5 Local time area). */
export function isValidCronExpr(cronExpr: string): boolean {
  try {
    // croner When the structure is analyzed, the illegal expression will be mistaken.
    new Cron(cronExpr);
    return true;
  } catch {
    return false;
  }
}
