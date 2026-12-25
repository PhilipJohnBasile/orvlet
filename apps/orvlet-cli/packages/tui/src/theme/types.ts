import type { ColorInput } from "@mbears/opentui-core";
import type { UiThemeMode, UiThemePreference } from "@orvlet/contracts";

/** A chrome colour: a `#rrggbb` string, or an OpenTUI colour (terminal default under NO_COLOR). */
export type TuiColor = ColorInput;

export type { UiThemeMode as TuiThemeMode, UiThemePreference as TuiThemePreference };

export type TuiThemeTokens = {
  mode: UiThemeMode;
  primary: TuiColor;
  secondary: TuiColor;
  accent: TuiColor;
  error: TuiColor;
  warning: TuiColor;
  success: TuiColor;
  info: TuiColor;
  text: TuiColor;
  textMuted: TuiColor;
  selectedListItemText: TuiColor;
  background: TuiColor;
  backgroundPanel: TuiColor;
  backgroundElement: TuiColor;
  backgroundMenu: TuiColor;
  backgroundMessageUser: TuiColor;
  border: TuiColor;
  borderActive: TuiColor;
  borderSubtle: TuiColor;
  diffAdded: TuiColor;
  diffRemoved: TuiColor;
  diffContext: TuiColor;
  diffHunkHeader: TuiColor;
  diffHighlightAdded: TuiColor;
  diffHighlightRemoved: TuiColor;
  diffAddedBg: TuiColor;
  diffRemovedBg: TuiColor;
  diffContextBg: TuiColor;
  diffLineNumber: TuiColor;
  diffAddedLineNumberBg: TuiColor;
  diffRemovedLineNumberBg: TuiColor;
  markdownText: TuiColor;
  markdownHeading: TuiColor;
  markdownLink: TuiColor;
  markdownLinkText: TuiColor;
  markdownCode: TuiColor;
  markdownBlockQuote: TuiColor;
  markdownEmph: TuiColor;
  markdownStrong: TuiColor;
  markdownHorizontalRule: TuiColor;
  markdownListItem: TuiColor;
  markdownListEnumeration: TuiColor;
  markdownImage: TuiColor;
  markdownImageText: TuiColor;
  markdownCodeBlock: TuiColor;
  syntaxComment: TuiColor;
  syntaxKeyword: TuiColor;
  syntaxFunction: TuiColor;
  syntaxVariable: TuiColor;
  syntaxString: TuiColor;
  syntaxNumber: TuiColor;
  syntaxType: TuiColor;
  syntaxOperator: TuiColor;
  syntaxPunctuation: TuiColor;
  thinkingOpacity: number;
};

export type TuiLegacyPalette = {
  accent: TuiColor;
  background: TuiColor;
  border: TuiColor;
  danger: TuiColor;
  muted: TuiColor;
  panel: TuiColor;
  panelAlt: TuiColor;
  success: TuiColor;
  text: TuiColor;
  userMessageBackground: TuiColor;
  warning: TuiColor;
};

