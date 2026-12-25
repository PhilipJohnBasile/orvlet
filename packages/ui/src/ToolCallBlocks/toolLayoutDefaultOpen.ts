import { createContext } from "react";

/**
 * Whether tool cards start expanded (specs/transcript-views.md: Verbose). A card the user opened or
 * closed keeps that choice.
 */
export const ToolLayoutDefaultOpenContext = createContext(false);

/** Whether each turn's work history starts open without opening tool cards (Thinking view). */
export const WorkHistoryDefaultOpenContext = createContext(false);
